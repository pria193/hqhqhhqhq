const fs = require("fs");
const path = require("path");

const DB_FILE = path.join(__dirname, "data.json");

let state = {
  users: {},
  transactions: {},
};

function loadState() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, "utf8");
      const parsed = JSON.parse(raw);
      state = {
        users: parsed && typeof parsed.users === "object" && parsed.users ? parsed.users : {},
        transactions:
          parsed && typeof parsed.transactions === "object" && parsed.transactions
            ? parsed.transactions
            : {},
      };
    } else {
      state = { users: {}, transactions: {} };
      saveState();
    }
  } catch (err) {
    console.warn("Gagal memuat data.json, membuat ulang state baru:", err.message);
    state = { users: {}, transactions: {} };
    saveState();
  }
}

function saveState() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2), "utf8");
  } catch (err) {
    console.warn("Gagal menyimpan data.json:", err.message);
  }
}

function initDb() {
  loadState();
}

function upsertUser(userId, username = "", firstName = "") {
  const key = String(userId);
  const existing = state.users[key] || {
    user_id: Number(userId),
    username: "",
    first_name: "",
    premium_until: 0,
    created_at: Math.floor(Date.now() / 1000),
  };

  existing.user_id = Number(userId);
  if (username !== undefined && username !== null) {
    existing.username = String(username);
  }
  if (firstName !== undefined && firstName !== null) {
    existing.first_name = String(firstName);
  }
  existing.updated_at = Math.floor(Date.now() / 1000);

  state.users[key] = existing;
  saveState();
  return existing;
}

function getUser(userId) {
  return state.users[String(userId)] || null;
}

function isUserPremium(userId) {
  const row = getUser(userId);
  if (!row) return false;
  const untilTs = Number(row.premium_until || 0);
  const nowTs = Math.floor(Date.now() / 1000);
  return untilTs > nowTs;
}

function grantPremium(userId, days) {
  const nowTs = Math.floor(Date.now() / 1000);
  const existing = upsertUser(userId);
  const currentUntil = Number(existing.premium_until || 0);
  const baseTs = currentUntil > nowTs ? currentUntil : nowTs;
  const addedSeconds = Math.max(0, Number(days || 0)) * 86400;
  const newUntil = baseTs + addedSeconds;

  existing.premium_until = newUntil;
  existing.updated_at = nowTs;
  state.users[String(userId)] = existing;
  saveState();
  return newUntil;
}

function createTransaction({
  orderId,
  transactionId = "",
  userId,
  packageCode,
  nominal,
  totalAmount,
  qrImage = "",
  expiresAt = "",
}) {
  const nowTs = Math.floor(Date.now() / 1000);
  const record = {
    order_id: String(orderId),
    transaction_id: String(transactionId || ""),
    user_id: Number(userId),
    package_code: String(packageCode),
    nominal: Number(nominal || 0),
    total_amount: Number(totalAmount || nominal || 0),
    qr_image: String(qrImage || ""),
    expires_at: String(expiresAt || ""),
    status: "pending",
    notified: false,
    created_at: nowTs,
    updated_at: nowTs,
  };

  state.transactions[record.order_id] = record;
  saveState();
  return record;
}

function getTransactionByOrder(orderId) {
  return state.transactions[String(orderId)] || null;
}

function getUserTransactions(userId, limit = 10) {
  const uid = Number(userId);
  return Object.values(state.transactions)
    .filter((t) => Number(t.user_id) === uid)
    .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
    .slice(0, Number(limit || 10));
}

function updateTransactionStatus(orderId, status, notified = undefined) {
  const key = String(orderId);
  const trx = state.transactions[key];
  if (!trx) return null;
  trx.status = String(status || "pending").toLowerCase();
  if (notified !== undefined) {
    trx.notified = Boolean(notified);
  }
  trx.updated_at = Math.floor(Date.now() / 1000);
  state.transactions[key] = trx;
  saveState();
  return trx;
}

module.exports = {
  initDb,
  upsertUser,
  getUser,
  isUserPremium,
  grantPremium,
  createTransaction,
  getTransactionByOrder,
  getUserTransactions,
  updateTransactionStatus,
};
