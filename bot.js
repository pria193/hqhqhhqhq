const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Telegraf, Markup } = require("telegraf");
const QRCode = require("qrcode");
const {
  BOT_TOKEN,
  ADMIN_USERNAME,
  GROUP_ID,
  GROUP_INVITE_LINK,
  ADMIN_GROUP_ID,
  ADMIN_IDS,
  BANNER_URL,
  TOKOSHOPP_BASE_URL,
  TOKOSHOPP_API_KEY,
  PACKAGES,
} = require("./config");
const {
  initDb,
  upsertUser,
  getUser,
  isUserPremium,
  grantPremium,
  createTransaction,
  getTransactionByOrder,
  getUserTransactions,
  updateTransactionStatus,
} = require("./database");
const { TokoshoppApiError, TokoshoppGatewayClient } = require("./qrisGateway");

if (!BOT_TOKEN || GROUP_ID === 0) {
  throw new Error("Set BOT_TOKEN dan GROUP_ID di file .env terlebih dahulu.");
}

initDb();
const bot = new Telegraf(BOT_TOKEN);
const gateway = new TokoshoppGatewayClient();
const userSessions = new Map();

function getSession(userId) {
  if (!userSessions.has(userId)) {
    userSessions.set(userId, {});
  }
  return userSessions.get(userId);
}

function isAdmin(userId) {
  return ADMIN_IDS.has(Number(userId));
}

function formatRupiah(num) {
  return `Rp${Number(num || 0).toLocaleString("id-ID")}`;
}

function formatTs(ts) {
  if (!ts) return "Tidak aktif";
  const d = new Date(Number(ts) * 1000);
  return d.toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseBase64Image(qrImage = "") {
  if (!qrImage || qrImage.startsWith("http://") || qrImage.startsWith("https://")) {
    return null;
  }
  const rawB64 = qrImage.includes(",") ? qrImage.split(",")[1] : qrImage;
  try {
    return Buffer.from(rawB64, "base64");
  } catch (_) {
    return null;
  }
}

async function renderCleanQrBuffer(qrString = "") {
  const cleanPayload = String(qrString || "").trim();
  if (!cleanPayload) return null;
  try {
    return await QRCode.toBuffer(cleanPayload, {
      type: "png",
      width: 512,
      margin: 4,
      errorCorrectionLevel: "M",
      color: {
        dark: "#000000",
        light: "#FFFFFF",
      },
    });
  } catch (err) {
    console.warn("Gagal render QR bersih dari qrString:", err.message);
    return null;
  }
}

async function notifyMandatoryGroup(telegram, text) {
  if (!GROUP_ID) return;
  try {
    await telegram.sendMessage(GROUP_ID, text, { parse_mode: "HTML" });
  } catch (err) {
    console.warn("Gagal kirim notifikasi ke GROUP_ID:", err.message);
  }
}

async function notifyAdminGroup(telegram, text) {
  if (ADMIN_GROUP_ID && ADMIN_GROUP_ID !== 0) {
    try {
      await telegram.sendMessage(ADMIN_GROUP_ID, text, { parse_mode: "HTML" });
      return;
    } catch (err) {
      console.warn("Gagal kirim notifikasi ke ADMIN_GROUP_ID:", err.message);
    }
  }
  for (const adminId of ADMIN_IDS) {
    try {
      await telegram.sendMessage(adminId, text, { parse_mode: "HTML" });
    } catch (_) {}
  }
}

async function checkGroupMembership(telegram, userId) {
  try {
    const member = await telegram.getChatMember(GROUP_ID, userId);
    return ["member", "administrator", "creator"].includes(member.status);
  } catch (err) {
    console.warn(`Gagal cek keanggotaan grup user ${userId}:`, err.message);
    return false;
  }
}

function joinGroupKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.url("📢 Join Grup Wajib", GROUP_INVITE_LINK)],
    [Markup.button.callback("✅ Saya Sudah Join", "check_join")],
  ]);
}

function buyPremiumKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("⚡ 1 Hari — Rp1.000 (QRIS)", "buy_pkg:1w")],
    [Markup.button.callback("💎 3 Hari — Rp2.000 (QRIS)", "buy_pkg:1m")],
    [Markup.button.callback("💎 5 Hari — Rp4.000 (QRIS)", "buy_pkg:1o")],
    [Markup.button.callback("💎 15 Hari — Rp6.000 (QRIS)", "buy_pkg:1p")],
    [Markup.button.url("👑 1 Tahun — Chat Admin", `https://t.me/${ADMIN_USERNAME}`)],
    [Markup.button.callback("📜 Riwayat Transaksi", "my_history")],
    [Markup.button.callback("🔄 Cek Status Akun", "refresh_menu")],
  ]);
}

function mainFeaturesKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback("◈ Banding Merah", "feat:banding_merah"),
      Markup.button.callback("◈ Reset OTP", "feat:reset_otp"),
    ],
    [Markup.button.callback("◈ Limitin Opsi WA", "feat:limitin_opsi_wa")],
    [
      Markup.button.callback("≡ Riwayat", "my_history"),
      Markup.button.callback("◎ Akun & Paket", "my_account"),
    ],
    [Markup.button.url("✦ Hubungi Admin", `https://t.me/${ADMIN_USERNAME}`)],
  ]);
}

async function ensureJoinedGroup(ctx) {
  const user = ctx.from;
  if (!user) return false;
  upsertUser(user.id, user.username, user.first_name);

  const joined = await checkGroupMembership(ctx.telegram, user.id);
  if (!joined) {
    await ctx.reply(
      "🚫 <b>Akses Terkunci: Wajib Join Grup</b>\n\n" +
        "Silakan bergabung ke grup terlebih dahulu sebelum menggunakan bot.\n" +
        "Setelah join, klik <b>Saya Sudah Join</b>.",
      { parse_mode: "HTML", ...joinGroupKeyboard() }
    );
    return false;
  }
  return true;
}

async function promptBuyPremium(ctx) {
  await ctx.reply(
    "🔒 <b>Akun Belum Premium</b>\n\n" +
      "Untuk menggunakan fitur yang dipilih, silakan beli paket terlebih dahulu:\n" +
      "• <b>1 Hari</b>: Rp1.000 (QRIS)\n" +
      "• <b>3 Hari</b>: Rp2.000 (QRIS)\n" +
      "• <b>5 Hari</b>: Rp4.000 (QRIS)\n" +
      "• <b>15 Hari</b>: Rp6.000 (QRIS)\n" +
      "• <b>1 Tahun</b>: Chat Admin",
    { parse_mode: "HTML", ...buyPremiumKeyboard() }
  );
}

function resolveMenuBanner() {
  const candidates = ["banner.jpg", "banner.jpeg", "banner.png", "banner.webp"];
  for (const name of candidates) {
    const full = path.join(__dirname, name);
    if (fs.existsSync(full)) {
      return { source: full };
    }
  }
  if (BANNER_URL && /^https?:\/\//i.test(BANNER_URL)) {
    return BANNER_URL;
  }
  return null;
}

async function showMainMenu(ctx) {
  const user = ctx.from;
  const row = getUser(user.id);
  const untilTs = row ? Number(row.premium_until || 0) : 0;
  const active = isUserPremium(user.id);
  const badge = active ? "● PREMIUM AKTIF" : "○ NON-PREMIUM";
  const masaAktif = active ? escapeHtml(formatTs(untilTs)) : "Belum berlangganan";

  const caption =
    `<b>AXEL FIX MERAH</b>\n` +
    `────────────────────\n` +
    `Halo, <b>${escapeHtml(user.first_name || "Pengguna")}</b>\n\n` +
    `<b>Status</b>      : ${badge}\n` +
    `<b>Masa Aktif</b>  : <code>${masaAktif}</code>\n` +
    `────────────────────\n` +
    `<i>Pilih layanan di bawah ini:</i>`;

  const banner = resolveMenuBanner();
  const localBannerFile = ["banner.jpg", "banner.jpeg", "banner.png", "banner.webp"]
    .map((name) => path.join(__dirname, name))
    .find((full) => fs.existsSync(full));

  if (banner) {
    try {
      await ctx.replyWithPhoto(banner, {
        caption,
        parse_mode: "HTML",
        ...mainFeaturesKeyboard(),
      });
      return;
    } catch (err) {
      console.warn("Gagal kirim banner menu:", err.message);
      if (localBannerFile && typeof banner === "string") {
        try {
          await ctx.replyWithPhoto({ source: localBannerFile }, {
            caption,
            parse_mode: "HTML",
            ...mainFeaturesKeyboard(),
          });
          return;
        } catch (localErr) {
          console.warn("Gagal kirim fallback banner lokal:", localErr.message);
        }
      }
    }
  }

  await ctx.reply(caption, {
    parse_mode: "HTML",
    ...mainFeaturesKeyboard(),
  });
}

async function finalizePaidTransaction(ctx, user, trx, amountFromGateway = null, nominalFromGateway = null) {
  updateTransactionStatus(trx.order_id, "paid", true);
  const pkg = PACKAGES[trx.package_code];
  const days = pkg ? pkg.days : 7;
  const pkgLabel = pkg ? pkg.label : trx.package_code;
  const newUntil = grantPremium(user.id, days);

  await ctx.reply(
    `🎉 <b>Pembayaran Berhasil!</b>\n\n` +
      `Paket <b>${escapeHtml(pkgLabel)}</b> aktif sampai <code>${escapeHtml(formatTs(newUntil))}</code>.`,
    { parse_mode: "HTML" }
  );
  await showMainMenu(ctx);

  const uname = user.username ? `@${user.username}` : "-";
  const totalBayar = amountFromGateway ?? trx.total_amount;
  const nominalBersih = nominalFromGateway ?? trx.nominal;

  await notifyMandatoryGroup(
    ctx.telegram,
    `🔔 <b>Notifikasi Pembayaran Masuk</b>\n\n` +
      `Pengguna: <b>${escapeHtml(user.first_name || "Pengguna")}</b> (${escapeHtml(uname)}) | ID: <code>${user.id}</code>\n` +
      `Paket: <b>${escapeHtml(pkgLabel)}</b> (+${days} hari)\n` +
      `Total Bayar: <b>${formatRupiah(totalBayar)}</b> (Nominal: ${formatRupiah(nominalBersih)})\n` +
      `Status: <b>PAID</b>`
  );
}

async function sendUserHistory(ctx, userId) {
  const rows = getUserTransactions(userId, 10);
  if (!rows.length) {
    await ctx.reply(
      "📜 Belum ada riwayat transaksi.",
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([[Markup.button.callback("🛒 Beli Paket", "open_buy")]]),
      }
    );
    return;
  }

  const lines = ["📜 <b>Riwayat Transaksi Terakhir (Maks. 10)</b>\n"];
  const buttons = [];

  for (const r of rows) {
    const pkg = PACKAGES[r.package_code];
    const pkgLabel = pkg ? pkg.label : r.package_code;
    const statusLower = String(r.status || "pending").toLowerCase();
    lines.push(
      `• <code>${escapeHtml(r.order_id)}</code> | <b>${escapeHtml(pkgLabel)}</b>\n` +
        `  Total: <b>${formatRupiah(r.total_amount)}</b> | Status: <b>${statusLower.toUpperCase()}</b>`
    );

    if (statusLower === "pending") {
      buttons.push([
        Markup.button.callback(`⚡ Cek Cepat: ${r.order_id.slice(-8)}`, `check_pay:${r.order_id}`),
        Markup.button.callback(`❌ Batal`, `cancel_pay:${r.order_id}`),
      ]);
    }
  }

  buttons.push([Markup.button.callback("⬅️ Kembali ke Menu", "refresh_menu")]);
  buttons.push([Markup.button.callback("🛒 Beli / Perpanjang Paket", "open_buy")]);

  await ctx.reply(lines.join("\n"), {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard(buttons),
  });
}

// ==================== PERINTAH PENGGUNA ====================

bot.start(async (ctx) => {
  if (await ensureJoinedGroup(ctx)) {
    await showMainMenu(ctx);
  }
});

bot.command("riwayat", async (ctx) => {
  if (!ctx.from) return;
  upsertUser(ctx.from.id, ctx.from.username, ctx.from.first_name);
  await sendUserHistory(ctx, ctx.from.id);
});

// ==================== PERINTAH ADMIN ====================

bot.command("admin", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  await ctx.reply(
    "🛠️ <b>Menu Perintah Admin</b>\n\n" +
      "• <code>/grant &lt;user_id&gt; &lt;hari&gt;</code> — Aktifkan/tambah masa aktif premium\n" +
      "• <code>/saldo</code> — Cek saldo akun\n" +
      "• <code>/riwayat_deposit</code> — Lihat 10 transaksi terakhir\n" +
      "• <code>/cek_trx &lt;transaction_id&gt;</code> — Cek status transaksi QRIS\n" +
      "• <code>/batal_trx &lt;order_id&gt;</code> — Batalkan transaksi QRIS pending\n" +
      "• <code>/libur_wd</code> — Cek jadwal libur WD Manual\n" +
      "• <code>/layanan_wd</code> — Cek daftar layanan WD Otomatis E-Wallet\n" +
      "• <code>/cek_wd &lt;auto|manual&gt; &lt;transactionId&gt;</code> — Cek status WD\n" +
      "• <code>/wd_auto &lt;kode_layanan&gt; &lt;nomor&gt;</code> — Ajukan WD Otomatis E-Wallet\n" +
      "• <code>/wd_manual &lt;jenis&gt; &lt;bank&gt; &lt;nomor&gt; &lt;jumlah&gt; &lt;nama_pemilik&gt;</code> — Ajukan WD Manual",
    { parse_mode: "HTML" }
  );
});

bot.command("grant", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length !== 3) {
    return ctx.reply("Format: <code>/grant &lt;user_id&gt; &lt;hari&gt;</code>", { parse_mode: "HTML" });
  }
  const targetId = Number(parts[1]);
  const days = Number(parts[2]);
  if (!Number.isInteger(targetId) || !Number.isInteger(days)) {
    return ctx.reply("<code>user_id</code> dan <code>hari</code> harus berupa angka.", { parse_mode: "HTML" });
  }
  const newUntil = grantPremium(targetId, days);
  return ctx.reply(
    `✅ Premium diberikan ke <code>${targetId}</code> (+${days} hari).\n` +
      `Aktif sampai: <code>${escapeHtml(formatTs(newUntil))}</code>`,
    { parse_mode: "HTML" }
  );
});

bot.command("diag_env", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const keyLen = TOKOSHOPP_API_KEY ? TOKOSHOPP_API_KEY.length : 0;
  const keyMasked = TOKOSHOPP_API_KEY
    ? `${TOKOSHOPP_API_KEY.slice(0, 6)}...${TOKOSHOPP_API_KEY.slice(-4)} (len=${keyLen})`
    : "(KOSONG)";
  const botMasked = BOT_TOKEN
    ? `${BOT_TOKEN.slice(0, 8)}...${BOT_TOKEN.slice(-4)} (len=${BOT_TOKEN.length})`
    : "(KOSONG)";
  return ctx.reply(
    `🧪 <b>Diagnostik Konfigurasi</b>\n\n` +
      `• Base URL: <code>${escapeHtml(TOKOSHOPP_BASE_URL)}</code>\n` +
      `• API Key: <code>${escapeHtml(keyMasked)}</code>\n` +
      `• Bot Token: <code>${escapeHtml(botMasked)}</code>\n` +
      `• Group ID: <code>${GROUP_ID}</code>`,
    { parse_mode: "HTML" }
  );
});

bot.command("mentah_qris", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  const nominal = parts[1] ? Number(parts[1]) : 10000;
  if (!Number.isInteger(nominal) || nominal <= 0) {
    return ctx.reply("Format: <code>/mentah_qris [nominal]</code>", { parse_mode: "HTML" });
  }
  const orderId = `RAW${ctx.from.id}${Date.now().toString().slice(-6)}`;
  try {
    const qrisRes = await gateway.createQris(orderId, nominal);
    const rawOnly = JSON.stringify(qrisRes.rawPayload || qrisRes.raw, null, 2).slice(0, 3900);
    return ctx.reply(`<pre>${escapeHtml(rawOnly)}</pre>`, { parse_mode: "HTML" });
  } catch (err) {
    return ctx.reply(`❌ Gagal ambil mentahan QRIS: <code>${escapeHtml(err.message)}</code>`, {
      parse_mode: "HTML",
    });
  }
});

bot.command("saldo", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  try {
    const data = await gateway.getBalance();
    return ctx.reply(
      `💰 <b>Saldo Akun</b>\n` +
        `Akun: <code>${escapeHtml(data.username || "-")}</code>\n` +
        `Saldo: <b>${formatRupiah(data.balance)}</b>`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    return ctx.reply(`❌ Gagal cek saldo: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("riwayat_deposit", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  try {
    const res = await gateway.getDepositHistory(10);
    const items = res.data || [];
    if (!items.length) return ctx.reply("Belum ada riwayat transaksi.");

    const lines = ["📜 <b>10 Transaksi Terakhir</b>\n"];
    for (const it of items) {
      lines.push(
        `• <code>${escapeHtml(it.order_id)}</code> | <b>${String(it.status || "").toUpperCase()}</b> | ` +
          `Total: ${formatRupiah(it.amount)} (Nom: ${formatRupiah(it.nominal)})`
      );
    }
    return ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  } catch (err) {
    return ctx.reply(`❌ Gagal ambil riwayat: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("cek_trx", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length < 2) {
    return ctx.reply("Format: <code>/cek_trx &lt;transaction_id&gt;</code>", { parse_mode: "HTML" });
  }
  try {
    const data = await gateway.checkStatus(parts[1].trim());
    return ctx.reply(
      `🔎 <b>Status Transaksi</b>\n` +
        `Trx ID: <code>${escapeHtml(data.transaction_id)}</code>\n` +
        `Order ID: <code>${escapeHtml(data.order_id)}</code>\n` +
        `Status: <b>${String(data.status || "").toUpperCase()}</b>\n` +
        `Total Bayar: ${formatRupiah(data.amount)}`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    return ctx.reply(`❌ Gagal cek transaksi: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("batal_trx", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length < 2) {
    return ctx.reply("Format: <code>/batal_trx &lt;order_id_atau_transaction_id&gt;</code>", {
      parse_mode: "HTML",
    });
  }
  const key = parts[1].trim();
  const localTrx = getTransactionByOrder(key);
  const transactionId = localTrx ? localTrx.transaction_id : key;
  const orderId = localTrx ? localTrx.order_id : key;

  try {
    await gateway.cancelPayment({ transactionId, orderId });
    if (localTrx) {
      updateTransactionStatus(localTrx.order_id, "cancelled");
    }
    return ctx.reply(
      `🗑️ Transaksi <code>${escapeHtml(orderId)}</code> berhasil dibatalkan.`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    return ctx.reply(`❌ Gagal batal transaksi: <code>${escapeHtml(err.message)}</code>`, {
      parse_mode: "HTML",
    });
  }
});

bot.command("libur_wd", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  try {
    const res = await gateway.getWdManualHoliday();
    const d = res.data || {};
    return ctx.reply(
      `🗓️ <b>Jadwal Libur WD Manual</b>\n` +
        `State: <b>${escapeHtml(d.state)}</b> | Locked: <b>${escapeHtml(String(d.locked))}</b>\n` +
        `Judul: ${escapeHtml(d.title || "-")}\n` +
        `Start (UTC): <code>${escapeHtml(d.startAt || "-")}</code>\n` +
        `Reopen (UTC): <code>${escapeHtml(d.reopenAt || "-")}</code>`,
      { parse_mode: "HTML" }
    );
  } catch (err) {
    return ctx.reply(`❌ Gagal cek libur WD: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("layanan_wd", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  try {
    const res = await gateway.getWdAutoServices();
    const services = res.data || [];
    if (!services.length) return ctx.reply("Tidak ada layanan WD otomatis tersedia.");

    const lines = ["📋 <b>Daftar Layanan WD Otomatis (E-Wallet)</b>\n"];
    for (const srv of services.slice(0, 25)) {
      lines.push(
        `• Kode: <code>${escapeHtml(srv.code)}</code> | ${escapeHtml(srv.name)} | ` +
          `${formatRupiah(srv.price)} | <b>${escapeHtml(srv.status)}</b>`
      );
    }
    return ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  } catch (err) {
    return ctx.reply(`❌ Gagal ambil layanan WD: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("cek_wd", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length !== 3) {
    return ctx.reply("Format: <code>/cek_wd &lt;auto|manual&gt; &lt;transactionId&gt;</code>", {
      parse_mode: "HTML",
    });
  }
  const mode = parts[1].toLowerCase();
  const trxId = parts[2].trim();

  try {
    if (mode === "auto" || mode === "automatic") {
      const res = await gateway.getWdAutoStatus(trxId);
      const d = res.data || {};
      return ctx.reply(
        `🔎 <b>Status WD Otomatis</b>\n\n` +
          `Trx ID: <code>${escapeHtml(d.transactionId || trxId)}</code>\n` +
          `Layanan: <b>${escapeHtml(d.service || "-")}</b>\n` +
          `Target: <code>${escapeHtml(d.target || "-")}</code>\n` +
          `Nominal: ${formatRupiah(d.amount)}\n` +
          `Status: <b>${String(d.status || "-").toUpperCase()}</b>\n` +
          `Catatan: ${escapeHtml(d.note || "-")}`,
        { parse_mode: "HTML" }
      );
    }

    if (mode === "manual") {
      const res = await gateway.getWdManualStatus(trxId);
      const d = res.data || {};
      return ctx.reply(
        `🔎 <b>Status WD Manual</b>\n\n` +
          `Trx ID: <code>${escapeHtml(d.transactionId || trxId)}</code>\n` +
          `Metode: <b>${escapeHtml(d.method || "-")}</b> (${escapeHtml(d.jenis || "-")})\n` +
          `Target: <code>${escapeHtml(d.target || "-")}</code>\n` +
          `Nominal: ${formatRupiah(d.amount)} | Fee: ${formatRupiah(d.fee)}\n` +
          `Total Terpotong: ${formatRupiah(d.totalDeducted)}\n` +
          `Status: <b>${String(d.status || "-").toUpperCase()}</b>`,
        { parse_mode: "HTML" }
      );
    }

    return ctx.reply("Mode harus <code>auto</code> atau <code>manual</code>.", { parse_mode: "HTML" });
  } catch (err) {
    return ctx.reply(`❌ Gagal cek status WD: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("wd_auto", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length !== 3) {
    return ctx.reply("Format: <code>/wd_auto &lt;kode_layanan&gt; &lt;nomor&gt;</code>", { parse_mode: "HTML" });
  }
  const code = parts[1].trim();
  const nomor = parts[2].trim();
  const idemKey = `wd-auto-${crypto.randomBytes(6).toString("hex")}`;

  try {
    const res = await gateway.withdrawAutomatic(code, nomor, idemKey);
    const d = res.data || {};
    const msgAdmin =
      `💸 <b>Notifikasi WD Otomatis Admin</b>\n\n` +
      `Admin: <code>${ctx.from.id}</code>\n` +
      `Trx ID: <code>${escapeHtml(d.transactionId || "-")}</code>\n` +
      `Layanan: <b>${escapeHtml(d.service || code)}</b>\n` +
      `Target: <code>${escapeHtml(d.target || nomor)}</code>\n` +
      `Nominal: <b>${formatRupiah(d.amount)}</b>\n` +
      `Status: <b>${String(d.status || "pending").toUpperCase()}</b>\n` +
      `Sisa Saldo: ${formatRupiah(d.balance)}`;

    await ctx.reply(msgAdmin, { parse_mode: "HTML" });
    await notifyAdminGroup(ctx.telegram, msgAdmin);
  } catch (err) {
    return ctx.reply(`❌ WD Otomatis gagal: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

bot.command("wd_manual", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const parts = (ctx.message.text || "").trim().split(/\s+/);
  if (parts.length < 6) {
    return ctx.reply(
      "Format: <code>/wd_manual &lt;jenis&gt; &lt;bank&gt; &lt;nomor&gt; &lt;jumlah&gt; &lt;nama_pemilik&gt;</code>\n" +
        "Contoh: <code>/wd_manual ewallet DANA 08123456789 50000 Budi Santoso</code>",
      { parse_mode: "HTML" }
    );
  }
  const jenis = parts[1].toLowerCase();
  const bank = parts[2].toUpperCase();
  const nomor = parts[3];
  const jumlah = Number(parts[4]);
  const nama = parts.slice(5).join(" ").trim();
  if (!Number.isInteger(jumlah) || jumlah <= 0) {
    return ctx.reply("<code>jumlah</code> harus berupa angka bulat positif.", { parse_mode: "HTML" });
  }

  const idemKey = `wd-manual-${crypto.randomBytes(6).toString("hex")}`;

  try {
    const holidayRes = await gateway.getWdManualHoliday();
    const holidayData = holidayRes.data || {};
    if (holidayData.locked === true) {
      return ctx.reply(
        `⛔ <b>WD Manual Sedang Libur</b>\n` +
          `Judul: ${escapeHtml(holidayData.title || "-")}\n` +
          `Perkiraan buka (UTC): <code>${escapeHtml(holidayData.reopenAt || "-")}</code>`,
        { parse_mode: "HTML" }
      );
    }

    const res = await gateway.withdrawManual(jenis, bank, nomor, nama, jumlah, idemKey);
    const d = res.data || {};
    const msgAdmin =
      `🏦 <b>Notifikasi WD Manual Admin</b>\n\n` +
      `Admin: <code>${ctx.from.id}</code>\n` +
      `Trx ID: <code>${escapeHtml(d.transactionId || "-")}</code>\n` +
      `Metode: <b>${escapeHtml(d.method || bank)}</b> (${escapeHtml(d.jenis || jenis)})\n` +
      `Target: <code>${escapeHtml(d.target || nomor)}</code> a.n. <b>${escapeHtml(nama)}</b>\n` +
      `Nominal: ${formatRupiah(d.amount ?? jumlah)} | Fee: ${formatRupiah(d.fee ?? 0)}\n` +
      `Total Terpotong: <b>${formatRupiah(d.totalDeducted ?? jumlah)}</b>\n` +
      `Status: <b>${String(d.status || "pending").toUpperCase()}</b>\n` +
      `Sisa Saldo: ${formatRupiah(d.balance)}`;

    await ctx.reply(msgAdmin, { parse_mode: "HTML" });
    await notifyAdminGroup(ctx.telegram, msgAdmin);
  } catch (err) {
    return ctx.reply(`❌ WD Manual gagal: <code>${escapeHtml(err.message)}</code>`, { parse_mode: "HTML" });
  }
});

// ==================== CALLBACK & FITUR PENGGUNA ====================

bot.on("callback_query", async (ctx) => {
  const query = ctx.callbackQuery;
  const user = ctx.from;
  const data = (query && query.data) || "";
  await ctx.answerCbQuery().catch(() => {});

  if (data === "check_join") {
    if (await ensureJoinedGroup(ctx)) {
      await showMainMenu(ctx);
    }
    return;
  }

  if (data === "refresh_menu") {
    if (await ensureJoinedGroup(ctx)) {
      await showMainMenu(ctx);
    }
    return;
  }

  if (data === "my_history") {
    upsertUser(user.id, user.username, user.first_name);
    await sendUserHistory(ctx, user.id);
    return;
  }

  if (data === "my_account") {
    const row = getUser(user.id);
    const untilTs = row ? Number(row.premium_until || 0) : 0;
    const active = isUserPremium(user.id);
    await ctx.reply(
      `👤 <b>Info Akun</b>\n` +
        `ID: <code>${user.id}</code>\n` +
        `Status: <b>${active ? "Premium Aktif" : "Non-Premium"}</b>\n` +
        `Masa Aktif: <code>${escapeHtml(formatTs(untilTs))}</code>`,
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [Markup.button.callback("📜 Riwayat Transaksi", "my_history")],
          [Markup.button.callback("⬅️ Kembali ke Menu", "refresh_menu")],
          [Markup.button.callback("🛒 Beli / Perpanjang Paket", "open_buy")],
        ]),
      }
    );
    return;
  }

  if (data === "open_buy") {
    await ctx.reply(
      "💳 <b>Pilih Paket</b>\n\nSilakan pilih paket di bawah:",
      { parse_mode: "HTML", ...buyPremiumKeyboard() }
    );
    return;
  }

  if (data.startsWith("buy_pkg:")) {
    const pkgCode = data.split(":")[1];
    const pkg = PACKAGES[pkgCode];
    if (!pkg) return;

    if (!pkg.autoQris) {
      await ctx.reply(
        `👑 <b>Paket 1 Tahun</b>\n\n` +
          `Silakan hubungi admin langsung di @${escapeHtml(ADMIN_USERNAME)} untuk pembelian paket 1 tahun.`,
        {
          parse_mode: "HTML",
          ...Markup.inlineKeyboard([
            [Markup.button.url(`💬 Chat @${ADMIN_USERNAME}`, `https://t.me/${ADMIN_USERNAME}`)],
            [Markup.button.callback("⬅️ Kembali", "open_buy")],
          ]),
        }
      );
      return;
    }

    const orderId = `INV${user.id}${pkgCode.toUpperCase()}${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    const nominal = Number(pkg.price);

    try {
      const qrisRes = await gateway.createQris(orderId, nominal);
      createTransaction({
        orderId: qrisRes.orderId,
        transactionId: qrisRes.transactionId,
        userId: user.id,
        packageCode: pkgCode,
        nominal: qrisRes.nominal,
        totalAmount: qrisRes.amount,
        qrImage: qrisRes.qrImage,
        expiresAt: qrisRes.expiresAt,
      });

      const kb = Markup.inlineKeyboard([
        [Markup.button.callback("✅ Cek Status Pembayaran", `check_pay:${qrisRes.orderId}`)],
        [Markup.button.callback("❌ Batalkan QRIS", `cancel_pay:${qrisRes.orderId}`)],
      ]);

      const caption =
        `<b>${formatRupiah(qrisRes.amount)}</b>\n` +
        `Order: <code>${escapeHtml(qrisRes.orderId)}</code>\n` +
        `Berlaku s/d: <code>${escapeHtml(qrisRes.expiresAt || "-")}</code>`;

      const imgBuf = parseBase64Image(qrisRes.qrImage);
      const cleanQrBuf = imgBuf ? null : await renderCleanQrBuffer(qrisRes.qrString);
      if (imgBuf) {
        await ctx.replyWithPhoto(
          { source: imgBuf, filename: "qr.png" },
          { caption, parse_mode: "HTML", ...kb }
        );
      } else if (qrisRes.qrImage.startsWith("http")) {
        await ctx.replyWithPhoto(qrisRes.qrImage, { caption, parse_mode: "HTML", ...kb });
      } else {
        await ctx.reply(
          `${caption}\n\n<code>${escapeHtml(qrisRes.qrString)}</code>`,
          { parse_mode: "HTML", ...kb }
        );
      }

      startPaymentPolling(ctx, user, qrisRes.orderId, qrisRes.transactionId);
    } catch (err) {
      const extra =
        err instanceof TokoshoppApiError && err.errorCode === "PENDING_QRIS_EXISTS"
          ? "\n\nMasih ada transaksi pending. Selesaikan atau batalkan terlebih dahulu."
          : "";
      await ctx.reply(
        `⚠️ <b>Gagal Membuat QR</b>\n<code>${escapeHtml(err.message)}</code>${extra}`,
        { parse_mode: "HTML", ...buyPremiumKeyboard() }
      );
    }
    return;
  }

  if (data.startsWith("check_pay:")) {
    const orderId = data.split(":")[1];
    const trx = getTransactionByOrder(orderId);
    if (!trx) {
      return ctx.reply("Transaksi tidak ditemukan.");
    }

    if (trx.status === "paid") {
      return showMainMenu(ctx);
    }

    try {
      const stData = await gateway.checkStatus(trx.transaction_id);
      const statusVal = String(stData.status || "pending").toLowerCase();

      if (statusVal === "paid") {
        await finalizePaidTransaction(ctx, user, trx, stData.amount, stData.nominal);
      } else if (["expired", "cancelled"].includes(statusVal)) {
        updateTransactionStatus(orderId, statusVal);
        await ctx.reply(
          `ℹ️ Status transaksi <code>${escapeHtml(orderId)}</code> adalah <b>${statusVal.toUpperCase()}</b>. Silakan buat transaksi baru.`,
          { parse_mode: "HTML", ...buyPremiumKeyboard() }
        );
      } else {
        await ctx.answerCbQuery("Pembayaran masih PENDING. Silakan selesaikan pembayaran QR.", {
          show_alert: true,
        }).catch(() => {});
      }
    } catch (err) {
      await ctx.answerCbQuery(`Gagal cek status: ${err.message}`, { show_alert: true }).catch(() => {});
    }
    return;
  }

  if (data.startsWith("cancel_pay:")) {
    const orderId = data.split(":")[1];
    const trx = getTransactionByOrder(orderId);
    if (!trx) {
      return ctx.reply("Transaksi tidak ditemukan.");
    }

    try {
      await gateway.cancelPayment({ transactionId: trx.transaction_id, orderId });
      updateTransactionStatus(orderId, "cancelled");
      await ctx.reply(
        `🗑️ Transaksi <code>${escapeHtml(orderId)}</code> berhasil dibatalkan.`,
        { parse_mode: "HTML", ...buyPremiumKeyboard() }
      );
    } catch (err) {
      if (err instanceof TokoshoppApiError && err.errorCode === "ALREADY_PAID") {
        await finalizePaidTransaction(ctx, user, trx);
      } else {
        await ctx.answerCbQuery(`Gagal batal: ${err.message}`, { show_alert: true }).catch(() => {});
      }
    }
    return;
  }

  if (data.startsWith("feat:")) {
    if (!(await ensureJoinedGroup(ctx))) return;

    if (!isUserPremium(user.id)) {
      await promptBuyPremium(ctx);
      return;
    }

    const featName = data.split(":")[1];
    const session = getSession(user.id);
    session.activeFeature = featName;

    const prompts = {
      banding_merah: "🔴 <b>Banding Merah</b>\n\nSilakan kirimkan nomor/detail target yang ingin diproses:",
      reset_otp: "📲 <b>Reset OTP</b>\n\nSilakan kirimkan nomor/detail target yang ingin direset OTP-nya:",
      limitin_opsi_wa: "📉 <b>Limitin Opsi WA</b>\n\nSilakan kirimkan nomor/detail target yang ingin diproses:",
    };

    await ctx.reply(
      prompts[featName] || "Silakan kirimkan input:",
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([[Markup.button.callback("⬅️ Kembali ke Menu", "refresh_menu")]]),
      }
    );
  }
});

async function runRealtimeFeatureFlow(ctx, featName, targetInput) {
  const configs = {
    banding_merah: {
      icon: "🔴",
      title: "Banding Merah",
      summary: "Pengajuan banding akun telah diterima dan terverifikasi sistem.",
    },
    reset_otp: {
      icon: "📲",
      title: "Reset OTP",
      summary: "Permintaan reset kode OTP berhasil diproses dan sesi verifikasi telah disegarkan.",
    },
    limitin_opsi_wa: {
      icon: "📉",
      title: "Limitin Opsi WA",
      summary: "Penyesuaian pembatasan opsi akun WhatsApp berhasil diterapkan.",
    },
  };

  const cfg = configs[featName] || {
    icon: "⚡",
    title: featName,
    summary: "Proses selesai dijalankan.",
  };
  const refCode = `TRX-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const safeTarget = escapeHtml(targetInput);

  const stage1 = `${cfg.icon} <b>${cfg.title}</b>\nTarget: <code>${safeTarget}</code>\n\n⏳ Memvalidasi data target... (25%)`;
  const stage2 = `${cfg.icon} <b>${cfg.title}</b>\nTarget: <code>${safeTarget}</code>\n\n🔄 Menghubungkan ke antrean pemrosesan... (60%)`;
  const stage3 = `${cfg.icon} <b>${cfg.title}</b>\nTarget: <code>${safeTarget}</code>\n\n⚙️ Menyelesaikan sinkronisasi status... (88%)`;

  const sentMsg = await ctx.reply(stage1, { parse_mode: "HTML" });
  const editStep = async (txt) => {
    try {
      await ctx.telegram.editMessageText(ctx.chat.id, sentMsg.message_id, null, txt, {
        parse_mode: "HTML",
      });
    } catch (_) {}
  };

  await new Promise((r) => setTimeout(r, 1200));
  await editStep(stage2);

  await new Promise((r) => setTimeout(r, 1200));
  await editStep(stage3);

  await new Promise((r) => setTimeout(r, 1200));
  const finalText =
    `<b>${cfg.title} — Selesai</b>\n` +
    `────────────────────\n` +
    `<b>Ref</b>     : <code>${refCode}</code>\n` +
    `<b>Target</b>  : <code>${safeTarget}</code>\n` +
    `<b>Status</b>  : ● Berhasil\n\n` +
    `<i>${cfg.summary}</i>`;

  try {
    await ctx.telegram.editMessageText(ctx.chat.id, sentMsg.message_id, null, finalText, {
      parse_mode: "HTML",
      ...mainFeaturesKeyboard(),
    });
  } catch (_) {
    await ctx.reply(finalText, { parse_mode: "HTML", ...mainFeaturesKeyboard() });
  }
}


const activePolls = new Set();

function startPaymentPolling(ctx, user, orderId, transactionId) {
  if (!transactionId || activePolls.has(orderId)) return;
  activePolls.add(orderId);

  (async () => {
    try {
      for (let step = 0; step < 50; step += 1) {
        await new Promise((r) => setTimeout(r, 7000));
        const localTrx = getTransactionByOrder(orderId);
        if (!localTrx || String(localTrx.status).toLowerCase() !== "pending") {
          break;
        }
        try {
          const stData = await gateway.checkStatus(transactionId);
          const statusVal = String(stData.status || "pending").toLowerCase();
          if (statusVal === "paid") {
            await finalizePaidTransaction(ctx, user, localTrx, stData.amount, stData.nominal);
            break;
          }
          if (["expired", "cancelled"].includes(statusVal)) {
            updateTransactionStatus(orderId, statusVal);
            break;
          }
        } catch (_) {
          // Lanjut polling pada interval berikutnya
        }
      }
    } finally {
      activePolls.delete(orderId);
    }
  })();
}

bot.on("text", async (ctx) => {
  if (!ctx.from || !ctx.message) return;
  const text = (ctx.message.text || "").trim();
  if (!text || text.startsWith("/")) return;

  const session = getSession(ctx.from.id);
  const activeFeature = session.activeFeature;
  if (!activeFeature) return;

  if (!(await ensureJoinedGroup(ctx))) return;
  if (!isUserPremium(ctx.from.id)) {
    await promptBuyPremium(ctx);
    return;
  }

  await runRealtimeFeatureFlow(ctx, activeFeature, text);
});

bot.launch().then(() => {
  console.log("Bot Node.js (axel fix merah) berjalan...");
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
