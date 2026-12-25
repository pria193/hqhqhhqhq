const axios = require("axios");
const { TOKOSHOPP_BASE_URL, TOKOSHOPP_API_KEY } = require("./config");

class TokoshoppApiError extends Error {
  constructor(message, { statusCode = null, errorCode = null, payload = null } = {}) {
    super(message);
    this.name = "TokoshoppApiError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.payload = payload;
  }
}

function normalizeBaseUrl(rawUrl) {
  let clean = String(rawUrl || "https://tokoshopp.web.id")
    .trim()
    .replace(/\/+$/, "");
  if (clean.endsWith("/api/v2")) {
    clean = clean.slice(0, -"/api/v2".length);
  }
  return clean;
}

function buildEndpoints(baseUrl) {
  return {
    createPayment: `${baseUrl}/api/payment/create`,
    checkStatus: `${baseUrl}/api/payment/status`,
    cancelPayment: `${baseUrl}/api/payment/cancel`,
    watermark: `${baseUrl}/api/watermark`,
    depositHistory: `${baseUrl}/api/v1/deposit/history`,
    wdBalance: `${baseUrl}/api/v1/withdraw/balance`,
    wdManualHoliday: `${baseUrl}/api/v1/withdraw/manual/holiday`,
    wdManualCreate: `${baseUrl}/api/v1/withdraw/manual`,
    wdManualStatus: (trxId) =>
      `${baseUrl}/api/v1/withdraw/manual/${encodeURIComponent(trxId)}/status`,
    wdAutoServices: `${baseUrl}/api/v1/withdraw/automatic/services`,
    wdAutoCreate: `${baseUrl}/api/v1/withdraw/automatic`,
    wdAutoStatus: (trxId) =>
      `${baseUrl}/api/v1/withdraw/automatic/${encodeURIComponent(trxId)}/status`,
  };
}

function isCloudflareChallengeHtml(respData) {
  if (typeof respData !== "string") return false;
  const lower = respData.toLowerCase();
  return (
    lower.includes("just a moment") ||
    lower.includes("cf-browser-verification") ||
    lower.includes("challenge-platform") ||
    lower.includes("enable javascript and cookies to continue") ||
    lower.includes("cloudflare")
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TokoshoppGatewayClient {
  constructor({ baseUrl = TOKOSHOPP_BASE_URL, apiKey = TOKOSHOPP_API_KEY, timeoutMs = 45000 } = {}) {
    if (!apiKey) {
      throw new Error("TOKOSHOPP_API_KEY belum diatur di file .env.");
    }
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.endpoints = buildEndpoints(this.baseUrl);
    this.http = axios.create({
      timeout: this.timeoutMs,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "x-api-key": this.apiKey,
        "X-API-Version": "v2",
      },
    });
  }

  async _request(
    method,
    url,
    { params = undefined, data = undefined, extraHeaders = undefined, retries = 1 } = {}
  ) {
    let lastErr = null;
    const maxAttempts = Math.max(1, retries + 1);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const resp = await this.http.request({
          method,
          url,
          params,
          data,
          headers: extraHeaders ? { ...extraHeaders } : undefined,
        });
        const payload = resp.data;

        if (isCloudflareChallengeHtml(payload)) {
          throw new TokoshoppApiError(
            "Diblokir proteksi tantangan Cloudflare dari IP server. Periksa whitelist IP atau proteksi WAF/Bot Fight Mode pada domain gateway.",
            {
              statusCode: resp.status,
              errorCode: "CLOUDFLARE_CHALLENGE",
              payload,
            }
          );
        }

        if (payload && typeof payload === "object" && payload.success === false) {
          throw new TokoshoppApiError(
            payload.message || "Permintaan ditolak oleh payment gateway.",
            {
              statusCode: resp.status,
              errorCode: payload.error || payload.code || payload.error_code || null,
              payload,
            }
          );
        }
        return payload;
      } catch (err) {
        if (err instanceof TokoshoppApiError) {
          throw err;
        }
        lastErr = err;
        const st = err.response ? err.response.status : null;
        const errCodeFromBody =
          err.response && err.response.data && typeof err.response.data === "object"
            ? err.response.data.error || err.response.data.code || null
            : null;

        // Error permanen: retry tidak membantu
        if (
          [400, 401, 403, 404, 423, 426].includes(st) ||
          errCodeFromBody === "PENDING_QRIS_EXISTS"
        ) {
          if (err.response) {
            const respData = err.response.data;
            if (st === 403 && isCloudflareChallengeHtml(respData)) {
              throw new TokoshoppApiError(
                "Diblokir proteksi Cloudflare (HTTP 403) dari IP server.",
                {
                  statusCode: 403,
                  errorCode: "CLOUDFLARE_403_CHALLENGE",
                  payload: respData,
                }
              );
            }
            const baseMsg =
              (respData && typeof respData === "object" && (respData.message || respData.error)) ||
              (typeof respData === "string" && respData.trim().slice(0, 140)) ||
              `HTTP ${st}`;
            const msg = String(baseMsg).includes(String(st))
              ? String(baseMsg)
              : `HTTP ${st}: ${String(baseMsg)}`;
            throw new TokoshoppApiError(msg, {
              statusCode: st,
              errorCode: errCodeFromBody,
              payload: respData,
            });
          }
        }

        const isTimeoutOrNet =
          err.code === "ECONNABORTED" ||
          err.code === "ETIMEDOUT" ||
          err.code === "ECONNRESET" ||
          !err.response ||
          st === 409 ||
          st === 429 ||
          st === 502 ||
          st === 503;

        if (isTimeoutOrNet && attempt < maxAttempts) {
          await sleep(st === 409 ? 3000 : 1500 * attempt);
          continue;
        }

        if (err.response) {
          const respData = err.response.data;
          if (st === 403 && isCloudflareChallengeHtml(respData)) {
            throw new TokoshoppApiError(
              "Diblokir proteksi Cloudflare (HTTP 403) dari IP server.",
              {
                statusCode: 403,
                errorCode: "CLOUDFLARE_403_CHALLENGE",
                payload: respData,
              }
            );
          }

          const baseMsg =
            (respData && typeof respData === "object" && (respData.message || respData.error)) ||
            (typeof respData === "string" && respData.trim().slice(0, 140)) ||
            `HTTP ${st}`;
          const msg = String(baseMsg).includes(String(st))
            ? String(baseMsg)
            : `HTTP ${st}: ${String(baseMsg)}`;
          throw new TokoshoppApiError(msg, {
            statusCode: st,
            errorCode: errCodeFromBody,
            payload: respData,
          });
        }

        throw new TokoshoppApiError(`Koneksi gateway gagal: ${err.message}`, {
          errorCode: err.code || "NETWORK_ERROR",
        });
      }
    }

    throw new TokoshoppApiError(lastErr ? lastErr.message : "Gagal menghubungi payment gateway.");
  }

  async createQris(orderId, nominal) {
    const cleanOrderId = String(orderId).trim();
    const numericAmount = Number(nominal);
    if (!cleanOrderId) throw new Error("orderId wajib diisi.");
    if (!Number.isInteger(numericAmount) || numericAmount < 1000) {
      throw new Error("amount harus berupa bilangan bulat (minimal Rp1.000).");
    }

    // Kirim ulang dengan order_id dan amount yang sama (maks 3 percobaan)
    const payload = await this._request("POST", this.endpoints.createPayment, {
      data: {
        amount: numericAmount,
        order_id: cleanOrderId,
      },
      retries: 2,
    });

    const data = payload && payload.data && typeof payload.data === "object" ? payload.data : payload || {};
    const trxId = String(
      data.transaction_id || data.trx_id || data.id || data.reference_id || ""
    ).trim();
    const resolvedOrderId = String(data.order_id || cleanOrderId).trim();
    const nomVal = Number(data.nominal ?? numericAmount);
    const adminFee = Number(data.admin_fee ?? data.fee ?? 0);
    const uniqueCode = Number(data.unique_code ?? 0);
    const totalAmount = Number(
      data.total ?? data.amount ?? data.total_amount ?? data.total_bayar ?? nomVal + adminFee + uniqueCode
    );
    const qrImage = String(
      data.qr_image || data.qr_url || data.image_url || data.qris_url || ""
    ).trim();
    const qrString = String(
      data.qr_string || data.qris_string || data.qr_code || data.raw_qr || ""
    ).trim();
    const expiresAt = String(
      data.expires_at || data.expired_at || data.expired_time || ""
    ).trim();
    const branding =
      data.branding && typeof data.branding === "object"
        ? data.branding
        : payload && payload.branding && typeof payload.branding === "object"
        ? payload.branding
        : null;

    if (!trxId && !qrImage && !qrString) {
      throw new TokoshoppApiError("Respons pembuatan QRIS tidak lengkap.", { payload });
    }

    return {
      orderId: resolvedOrderId,
      transactionId: trxId,
      nominal: nomVal,
      adminFee,
      uniqueCode,
      amount: totalAmount,
      qrImage,
      qrString,
      expiresAt,
      replayed: Boolean(data.replayed ?? (payload && payload.replayed)),
      branding,
      raw: data,
      rawPayload: payload,
    };
  }

  async checkStatus(transactionId) {
    const trxId = String(transactionId || "").trim();
    if (!trxId) throw new Error("transactionId wajib diisi.");

    const payload = await this._request("POST", this.endpoints.checkStatus, {
      data: { transaction_id: trxId },
      retries: 1,
    });
    const data = payload && payload.data && typeof payload.data === "object" ? payload.data : payload || {};

    return {
      transaction_id: String(data.transaction_id || trxId),
      order_id: String(data.order_id || ""),
      status: String(data.status || "pending").toLowerCase(),
      amount: Number(data.amount ?? data.total ?? data.total_amount ?? 0),
      nominal: Number(data.nominal ?? 0),
      paid_at: data.paid_at || null,
      raw: data,
    };
  }

  async cancelPayment({ transactionId = "", orderId = "" } = {}) {
    const trxId = String(transactionId || "").trim();
    const ordId = String(orderId || "").trim();
    if (!trxId && !ordId) {
      throw new Error("transactionId atau orderId wajib diisi untuk membatalkan transaksi.");
    }

    const body = trxId ? { transaction_id: trxId } : { order_id: ordId };

    return this._request("POST", this.endpoints.cancelPayment, {
      data: body,
      retries: 1,
    });
  }

  async getWatermarkConfig() {
    return this._request("GET", this.endpoints.watermark, { retries: 1 });
  }

  async getBalance() {
    const payload = await this._request("GET", this.endpoints.wdBalance, { retries: 1 });
    const data = payload && payload.data && typeof payload.data === "object" ? payload.data : payload || {};
    return {
      username: String(data.username || data.name || ""),
      balance: Number(data.balance ?? data.saldo ?? 0),
      currency: String(data.currency || "IDR"),
      raw: data,
    };
  }

  async getDepositHistory(limit = 10, offset = 0) {
    return this._request("GET", this.endpoints.depositHistory, {
      params: { limit, offset },
      retries: 1,
    });
  }

  async getWdManualHoliday() {
    return this._request("GET", this.endpoints.wdManualHoliday, { retries: 1 });
  }

  async getWdManualStatus(transactionId) {
    const payload = await this._request(
      "GET",
      this.endpoints.wdManualStatus(String(transactionId || "").trim()),
      { retries: 1 }
    );
    return payload && payload.data ? payload : { success: true, data: payload };
  }

  async withdrawManual(jenis, bank, nomor, namaPemilik, jumlah, idempotencyKey) {
    return this._request("POST", this.endpoints.wdManualCreate, {
      data: {
        jenis,
        bank,
        nomor,
        nama: namaPemilik,
        jumlah: Number(jumlah),
      },
      extraHeaders: {
        "Idempotency-Key": idempotencyKey,
      },
      retries: 0,
    });
  }

  async getWdAutoServices() {
    return this._request("GET", this.endpoints.wdAutoServices, { retries: 1 });
  }

  async getWdAutoStatus(transactionId) {
    const payload = await this._request(
      "GET",
      this.endpoints.wdAutoStatus(String(transactionId || "").trim()),
      { retries: 1 }
    );
    return payload && payload.data ? payload : { success: true, data: payload };
  }

  async withdrawAutomatic(code, nomor, idempotencyKey) {
    return this._request("POST", this.endpoints.wdAutoCreate, {
      data: {
        code,
        nomor,
      },
      extraHeaders: {
        "Idempotency-Key": idempotencyKey,
      },
      retries: 0,
    });
  }
}

module.exports = {
  TokoshoppApiError,
  TokoshoppGatewayClient,
};
