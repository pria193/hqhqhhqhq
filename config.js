require("dotenv").config();

function parseAdminIds(raw) {
  if (!raw) return new Set();
  return new Set(
    String(raw)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => Number(item))
      .filter((num) => Number.isInteger(num))
  );
}

const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "AxeLBaiks").trim().replace(/^@/, "");
const GROUP_ID = Number(process.env.GROUP_ID || "0");
const GROUP_INVITE_LINK = (process.env.GROUP_INVITE_LINK || "https://t.me/+-1O-vv3auxxhMjY1").trim();
const ADMIN_GROUP_ID = Number(process.env.ADMIN_GROUP_ID || "0");
const ADMIN_IDS = parseAdminIds(process.env.ADMIN_IDS || "");

const TOKOSHOPP_BASE_URL = (process.env.TOKOSHOPP_BASE_URL || "https://tokoshopp.web.id")
  .trim()
  .replace(/\/+$/, "");
const TOKOSHOPP_API_KEY = (process.env.TOKOSHOPP_API_KEY || "").trim();

const BANNER_URL = (process.env.BANNER_URL || "").trim();

const PACKAGES = {
  "1w": { code: "1w", label: "1 Hari", price: 1000, days: 1, autoQris: true },
  "1m": { code: "1m", label: "3 Hari", price: 2000, days: 3, autoQris: true },
  "1m": { code: "1m", label: "5 Hari", price: 4000, days: 5, autoQris: true },
  "1m": { code: "1m", label: "15 Hari", price: 6000, days: 15, autoQris: true },
  "1y": { code: "1y", label: "1 Tahun", price: null, days: 365, autoQris: false },
};

module.exports = {
  BOT_TOKEN,
  ADMIN_USERNAME,
  GROUP_ID,
  GROUP_INVITE_LINK,
  ADMIN_GROUP_ID,
  ADMIN_IDS,
  TOKOSHOPP_BASE_URL,
  TOKOSHOPP_API_KEY,
  BANNER_URL,
  PACKAGES,
};
