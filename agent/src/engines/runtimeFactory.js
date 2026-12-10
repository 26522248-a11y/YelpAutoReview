'use strict';
// Single wiring point. Both execution paths — one-shot CLI (orchestrator) and
// long-lived worker (daemonEngine) — must build their engines through this
// factory. Before this file existed the two paths constructed ActionEngine
// differently (the daemon silently dropped post-care wiring), which is exactly
// the class of bug that hides behind green tests.
//
// createRuntime takes optional deps so a caller that already owns a Bridge,
// proxies or forensics (CLI context, daemon start) does not open a second one.

const { Bridge } = require('../state/bridge');
const { Forensics } = require('../core/forensics');
const { ProxyPool } = require('../state/proxies');
const { IdentityStore } = require('../state/identity');
const { BaselineStore } = require('../state/baseline');
const { CoReviewGraph } = require('../analytics/graph');
const { ContentAuditor } = require('../content/style');
const { PreflightGuard } = require('../content/guard');
const timing = require('../content/timing');
const { BrowserSessions } = require('../core/browserSessions');
const { ReconEngine } = require('./recon');
const { ActionEngine } = require('./action');
const { createYelpAdapter } = require('../adapters/yelp');
const { MockAdapter, faultsFromEnv } = require('../adapters/mock');

const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };

// A browser handoff must be consumed immediately: keeping four recon browsers
// parked while action backlog builds is a memory/footprint leak, not a queue
// optimization. Non-browser transports keep the configured watermark.
function effectiveActionWatermark(cfg) {
  const configured = Number(cfg && cfg.recon && cfg.recon.actionWatermark) || 0;
  if (configured > 0 && cfg && cfg.adapters && cfg.adapters.actionTransport === 'browser') return 1;
  return configured;
}

function createRuntime(cfg, deps = {}) {
  const log = deps.log || NOOP_LOG;
  const bridge = deps.bridge || new Bridge(cfg.bridge.file, {
    leaseReconMs: cfg.bridge.leaseReconMs,
    leaseActionMs: cfg.bridge.leaseActionMs,
    busyTimeoutMs: cfg.timeouts.dbBusyMs,
    outboxMax: cfg.bridge.outboxMax,
  });
  const forensics = deps.forensics || new Forensics({
    dir: cfg.snapshot.dir,
    maxBytes: cfg.snapshot.maxBytes,
    maxNodes: cfg.snapshot.maxNodes,
    keep: cfg.snapshot.keep,
    log,
  });
  const proxies = deps.proxies || ProxyPool.fromFile(cfg.proxiesFile);
  const identity = deps.identity || new IdentityStore({ bridge, cfg, log });
  const baseline = deps.baseline || new BaselineStore({ bridge, cfg, log });
  const graph = deps.graph || new CoReviewGraph({ bridge, cfg, log });
  const content = deps.content || new ContentAuditor({ bridge, cfg });
  const guard = deps.guard || new PreflightGuard({
    cfg, bridge, log,
    identity, baseline, graph, content, timing,
  });
  const adapterFactory = deps.adapterFactory || (kind => {
    if (cfg.offline) return new MockAdapter({ cfg, log, faults: faultsFromEnv() });
    return createYelpAdapter({ cfg, log });
  });

  const browserSessions = deps.browserSessions || new BrowserSessions(
    cfg.chrome && cfg.chrome.browserSessionTtlMs,
  );

  const runtime = {
    cfg, log, bridge, forensics, proxies, browserSessions,
    identity, baseline, graph, content, guard, adapterFactory,

    reconEngine(adapter, opts = {}) {
      return new ReconEngine({
        cfg, bridge, adapter, proxies, forensics, log,
        loginSemaphore: opts.loginSemaphore || null,
        keepBrowser: !!opts.keepBrowser,
        browserSessions,
        offline: !!cfg.offline,
        filter: opts.filter || {},
        signal: opts.signal || null,
      });
    },

    actionEngine(adapter, opts = {}) {
      return new ActionEngine({
        cfg, bridge, adapter, proxies, forensics, log,
        offline: !!cfg.offline,
        filter: opts.filter || {},
        signal: opts.signal || null,
        browserSessions,
        identity, baseline, graph, content, guard,
      });
    },

    closeBrowsers() {
      if (browserSessions && typeof browserSessions.closeAll === 'function') {
        try { browserSessions.closeAll(); } catch (e) { /* ignore */ }
        return;
      }
      for (const b of browserSessions.values()) { try { b.close(); } catch (e) { /* ignore */ } }
      browserSessions.clear();
    },

    sweepBrowsers(at) {
      if (browserSessions && typeof browserSessions.sweep === 'function') return browserSessions.sweep(at);
      return 0;
    },

    close() {
      try { if (deps.adapterClose) deps.adapterClose(); } catch (e) { /* ignore */ }
    },
  };
  return runtime;
}

module.exports = { createRuntime, effectiveActionWatermark };
