'use strict';
// Nạp cấu hình: config.yaml (hoặc config.json cũ) + .env. Env luôn thắng file.
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const logger = require('./logger');

const ROOT = path.join(__dirname, '..');

function readAny(p) {
  const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  if (/\.ya?ml$/i.test(p)) return YAML.parse(raw) || {};
  return JSON.parse(raw);
}

function pickFile(explicit) {
  const list = [
    explicit,
    process.env.CONFIG_FILE,
    path.join(ROOT, 'config.yaml'),
    path.join(ROOT, 'config.yml'),
    path.join(ROOT, 'config.json'),
    path.join(ROOT, 'config.example.yaml'),
  ].filter(Boolean);
  return list.find(p => fs.existsSync(p)) || null;
}

function deepMerge(base, extra) {
  if (Array.isArray(extra)) return extra;
  if (!extra || typeof extra !== 'object') return extra === undefined ? base : extra;
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(extra)) out[k] = deepMerge(out[k], v);
  return out;
}

function bool(v, d = false) {
  if (v == null || v === '') return d;
  if (typeof v === 'boolean') return v;
  return /^(1|true|yes|on)$/i.test(String(v));
}
const num = (v, d) => (v == null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

function load(opts = {}) {
  const envPath = path.resolve(opts.envPath || process.env.ENV_FILE || path.join(ROOT, '.env'));
  try { if (fs.existsSync(envPath)) require('dotenv').config({ path: envPath, override: true, quiet: true }); } catch (e) { logger.warn('dotenv lỗi: ' + e.message); }

  const configPath = pickFile(opts.configPath ? path.resolve(opts.configPath) : null);
  let cfg = {};
  const example = path.join(ROOT, 'config.example.yaml');
  if (fs.existsSync(example) && example !== configPath) { try { cfg = deepMerge(cfg, readAny(example)); } catch (e) {} }
  if (configPath) {
    try { cfg = deepMerge(cfg, readAny(configPath)); }
    catch (e) { throw new Error(`Không đọc được cấu hình ${configPath}: ${e.message}`); }
  }
  if (!configPath) throw new Error('Không tìm thấy config.yaml/config.json. Copy config.example.yaml → config.yaml.');

  // .env overrides
  if (process.env.SPREADSHEET_ID) cfg.spreadsheetId = process.env.SPREADSHEET_ID;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) cfg.credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (process.env.CREDENTIALS_PATH) cfg.credentialsPath = process.env.CREDENTIALS_PATH;
  if (process.env.SHARE_EMAIL) cfg.shareEmail = process.env.SHARE_EMAIL;
  if (process.env.PROXIES_FILE) cfg.proxiesFile = process.env.PROXIES_FILE;

  cfg.llm = cfg.llm || {};
  if (process.env.LLM_API_KEY) cfg.llm.apiKey = process.env.LLM_API_KEY;
  if (process.env.LLM_BASE_URL) cfg.llm.baseUrl = process.env.LLM_BASE_URL;
  if (process.env.LLM_MODEL) cfg.llm.model = process.env.LLM_MODEL;
  if (process.env.LLM_MAX_TOKENS) cfg.llm.maxTokens = num(process.env.LLM_MAX_TOKENS, cfg.llm.maxTokens);

  cfg.workers = num(process.env.WORKERS, cfg.workers);
  cfg.perIp = num(process.env.PER_IP, cfg.perIp);
  cfg.rating = num(process.env.RATING, cfg.rating);
  cfg.dryRun = bool(process.env.DRY_RUN, false);

  cfg.options = cfg.options || {};
  cfg.options.peakOnly = bool(process.env.PEAK_ONLY, cfg.options.peakOnly !== false);

  cfg._meta = { configPath, envPath: fs.existsSync(envPath) ? envPath : null, root: ROOT };
  cfg._proxiesFile = path.resolve(opts.proxiesFile || cfg.proxiesFile || process.env.PROXIES_FILE || path.join(ROOT, 'proxies.txt'));

  // Validation mềm: trả về danh sách lỗi để doctor/runner quyết định.
  const errors = [];
  if (!cfg.spreadsheetId) errors.push('Thiếu spreadsheetId (config.yaml hoặc SPREADSHEET_ID trong .env)');
  if (!cfg.credentialsPath) errors.push('Thiếu credentialsPath (GOOGLE_APPLICATION_CREDENTIALS trong .env)');
  else if (!fs.existsSync(cfg.credentialsPath)) errors.push('Không thấy credentials: ' + cfg.credentialsPath);
  if (!cfg.llm || !cfg.llm.apiKey) errors.push('Thiếu LLM_API_KEY trong .env');
  cfg._errors = errors;
  return cfg;
}

module.exports = { load, readAny, deepMerge, ROOT };
