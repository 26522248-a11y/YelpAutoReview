'use strict';
// Central JSDoc typedefs for the agent core. This file has zero runtime cost:
// nothing is exported at runtime, `require()` of it returns {}. The types are
// consumed by `tsc` (checkJs) so camelCase/snake_case drift and wrong argument
// counts are caught before a run.
//
// Naming rule: DB rows keep snake_case; anything the engines build in memory is
// camelCase. A field that appears in both worlds is declared twice with the
// exact names, which is what makes the mismatch visible in the editor.

/**
 * @typedef {Object} ItemPayload
 * @property {string} alias             business alias (target)
 * @property {string} [name]
 * @property {number} [rating]
 * @property {string} text
 * @property {string} [queueId]
 * @property {string|null} [tz]
 * @property {string|null} [city]
 * @property {string[]} [softWarnings]
 * @property {number} [accountTier]
 * @property {number} [timeVisited]     unix seconds; single source of truth
 */

/**
 * @typedef {Object} ItemRow
 * @property {string} id
 * @property {string} account           email
 * @property {string} target            alias
 * @property {'PENDING'|'RUNNING'|'DONE'|'DEAD'} state
 * @property {string} idem_key
 * @property {number} priority
 * @property {number} attempts
 * @property {number} mutated
 * @property {number} next_run_at
 * @property {string|null} payload_json
 * @property {string|null} result_json
 * @property {string|null} drift_json
 * @property {string|null} error_code
 * @property {string|null} error_msg
 * @property {number} created_at
 * @property {number} updated_at
 * @property {ItemPayload} [payload]    parsed by Bridge.get()
 */

/**
 * @typedef {Object} AccountRow
 * @property {string} email
 * @property {string} pass
 * @property {string} state             new | valid | needs_email | blocked
 * @property {string|null} class
 * @property {number} review_count
 * @property {number|null} last_review_at
 * @property {number|null} last_action_at
 * @property {string|null} city
 * @property {string|null} tz
 * @property {string|null} locale
 * @property {string|null} metro
 * @property {string|null} sticky_proxy_id
 * @property {string|null} proxy_session
 * @property {string|null} profile_dir
 * @property {number} age_days
 * @property {number} hidden_rate
 * @property {number} link_attempts
 * @property {number} strikes
 * @property {string|null} home_address
 * @property {number|null} profile_synced_at
 * @property {Object|null} profile
 * @property {AuthSession|null} session
 */

/**
 * @typedef {Object} TargetRow
 * @property {string} alias
 * @property {string|null} biz         encid
 * @property {string|null} name
 * @property {string|null} city
 * @property {string|null} tz
 * @property {string|null} hours_json
 * @property {number} review_count
 * @property {number|null} last_action_at
 */

/**
 * @typedef {Object} AuthCookie
 * @property {string} name
 * @property {string} value
 * @property {string} [domain]
 * @property {string} [path]
 * @property {number} [expires]
 * @property {boolean} [secure]
 * @property {boolean} [httpOnly]
 */

/**
 * @typedef {Object} AuthSession
 * @property {AuthCookie[]} cookies
 * @property {string} [ua]
 * @property {string} [ip]
 * @property {Object} [location]
 */

/**
 * @typedef {Object} AuthContext
 * @property {string} proxy_url
 * @property {string} user_agent
 * @property {AuthCookie[]} cookies
 * @property {string} [tz]
 * @property {string} [locale]
 * @property {string} [ip]
 * @property {Function} absorb
 * @property {Function} [proxy]
 */

/**
 * @typedef {Object} ProxyEntry
 * @property {string} host
 * @property {number} port
 * @property {string} [u]              username / session token
 * @property {string} [p]
 * @property {'http'|'socks5'} [kind]
 * @property {string} key
 * @property {boolean} [explicit]
 */

/**
 * @typedef {Object} JobInput
 * @property {string} businessEncid
 * @property {number} rating
 * @property {string} comment
 * @property {string} reviewOrigin
 * @property {number} [timeVisited]    unix seconds, forwarded verbatim
 */

/**
 * @typedef {Object} CreateResult
 * @property {'created'|'already'|'needs_email'|'create_error'|'blocked'} verdict
 * @property {string|null} [encid]
 * @property {number} [status]
 * @property {string|null} [code]
 * @property {string} [via]
 * @property {Object} [shape]
 * @property {Object} [journey]
 * @property {Object} [submitAttempt]
 */

/**
 * @typedef {Object} GenStyle
 * @property {string} name
 * @property {number} weight
 * @property {number} minWords
 * @property {number} maxWords
 * @property {number} minSentences
 * @property {number} maxSentences
 * @property {number} maxExclaim
 * @property {boolean} requireDetail
 */

/**
 * @typedef {Object} AppConfig
 * @property {string} dataDir
 * @property {string|null} proxiesFile
 * @property {boolean} offline
 * @property {string} configPath
 * @property {string[]} errors
 * @property {Object} limits
 * @property {Object} timeouts
 * @property {Object} action
 * @property {Object} chrome
 * @property {Object} recon
 * @property {Object} adapters
 * @property {Object} seed
 * @property {Object} gen
 * @property {Object} observer
 * @property {Object} sheet
 * @property {Object} daemon
 * @property {Object} bridge
 * @property {Object} log
 * @property {Object} snapshot
 * @property {Object} retention
 */

module.exports = {};
