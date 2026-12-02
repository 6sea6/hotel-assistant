const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POLICY_VERSION = 'browser-first-v1';
const MAX_DATE_MS = 8640000000000000;
const controllers = new Map();

function abortError() {
  return Object.assign(new Error('任务已取消'), { name: 'AbortError' });
}

function wait(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      reject(abortError());
    };
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

function waitForRecovery(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const cancel = () => {
      signal.removeEventListener('abort', cancel);
      reject(abortError());
    };
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(
      () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      },
      (error) => {
        signal.removeEventListener('abort', cancel);
        reject(error);
      }
    );
  });
}

function retryAfterMs(headers = {}, now = Date.now()) {
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
  if (value === undefined || String(value).trim() === '') return null;
  if (/^\d+$/.test(String(value).trim())) return Math.min(Number(value) * 1000, MAX_DATE_MS - now);
  if (!/GMT$/i.test(String(value).trim())) return null;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function classifyAccessIssue(
  { httpStatus, businessCode, headers, challenge = false, login = false, source = '' } = {},
  now = Date.now()
) {
  let kind = '';
  if (Number(businessCode) === 203 || challenge) kind = 'risk_control';
  else if (Number(httpStatus) === 403) kind = 'access_denied';
  else if (Number(httpStatus) === 429) kind = 'rate_limited';
  else if (login) kind = 'login_required';
  if (!kind) return null;
  return {
    kind,
    source,
    httpStatus: Number(httpStatus) || null,
    businessCode: Number(businessCode) || null,
    detectedAt: new Date(now).toISOString(),
    resumeAt: Number(httpStatus) === 429 ? now + (retryAfterMs(headers, now) ?? 60000) : null,
    requiresUserAction: kind !== 'rate_limited'
  };
}

function accessError(issue) {
  const messages = {
    risk_control: '携程要求验证，已暂停自动采集。请人工处理后明确确认恢复。',
    access_denied: '携程拒绝访问，已停止自动重试。',
    rate_limited: issue.requiresUserAction
      ? '携程限流后尚未恢复，任务已暂停。请在冷却期结束后人工确认房价。'
      : '携程请求限流，采集正在等待允许恢复时间。',
    login_required: '携程登录状态需要确认；关闭浏览器不会自动恢复任务。'
  };
  const message = messages[issue.kind] || '采集已暂停';
  return Object.assign(
    new Error(issue.stateSaveFailed ? message + ' 本地暂停状态保存失败。' : message),
    {
      name: 'CtripAccessError',
      code: 'CTRIP_ACCESS_PAUSED',
      accessIssue: { ...issue }
    }
  );
}

class CtripAccessController {
  constructor({ statePath = '', now = Date.now, sleep = wait, random = Math.random } = {}) {
    this.statePath = statePath;
    this.now = now;
    this.sleep = sleep;
    this.random = random;
    this.listeners = new Set();
    this.issue = null;
    this.rateLimitUntil = null;
    this.probing = false;
    this.recoveryListeners = new Set();
    this.epoch = 0;
    this.metrics = {
      pauses: 0,
      recoveries: 0,
      retryCount: 0,
      cooldownMs: 0,
      blockedActions: 0,
      businessRequests: 0,
      duplicateRequests: 0,
      actionsAfterRisk: 0,
      inFlightAtPause: 0
    };
    if (statePath && fs.existsSync(statePath)) {
      // An unreadable state must not silently clear an access restriction.
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      this.issue = saved.accessIssue || null;
      this.rateLimitUntil = saved.rateLimitUntil ?? this.issue?.resumeAt ?? null;
      if (this.issue?.probeAttempted) this.issue.requiresUserAction = true;
      this.epoch = Number(saved.epoch) || 0;
    }
  }

  persist() {
    if (!this.statePath) return;
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(
      temporary,
      JSON.stringify({
        accessIssue: this.issue,
        rateLimitUntil: this.rateLimitUntil,
        epoch: this.epoch
      }),
      'utf8'
    );
    fs.renameSync(temporary, this.statePath);
  }

  report(signal) {
    const issue = classifyAccessIssue(signal, this.now());
    return issue && this.recordIssue(issue);
  }

  recordIssue(issue) {
    if (issue.resumeAt != null) {
      this.rateLimitUntil = Math.max(this.rateLimitUntil ?? issue.resumeAt, issue.resumeAt);
    }
    const previous = this.issue;
    if (
      previous?.requiresUserAction &&
      (previous.kind !== 'rate_limited' || issue.kind === 'rate_limited')
    ) {
      if (previous.resumeAt === this.rateLimitUntil && !previous.stateSaveFailed) return previous;
      issue = previous;
    }
    const activeIssue = {
      ...issue,
      resumeAt: this.rateLimitUntil,
      requiresUserAction: Boolean(
        issue.requiresUserAction ||
        previous?.requiresUserAction ||
        this.probing ||
        previous?.probeAttempted
      )
    };
    delete activeIssue.stateSaveFailed;
    this.issue = activeIssue;
    this.metrics.pauses += 1;
    try {
      this.persist();
    } catch (cause) {
      activeIssue.requiresUserAction = true;
      activeIssue.stateSaveFailed = true;
      throw Object.assign(accessError(activeIssue), { cause });
    } finally {
      // A failed state write must still cancel every active browser operation.
      for (const listener of this.listeners) listener(activeIssue);
    }
    return activeIssue;
  }

  assertAllowed() {
    if (this.issue) {
      this.metrics.blockedActions += 1;
      throw accessError(this.issue);
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onRecovery(listener) {
    this.recoveryListeners.add(listener);
    return () => this.recoveryListeners.delete(listener);
  }

  confirmRecovery({ userConfirmed = false, pageVerified = false } = {}) {
    if (!userConfirmed || !pageVerified || this.probing) return false;
    // Confirmation addresses the manual restriction. Only a successful probe clears a 429.
    const previous = this.issue;
    this.issue =
      this.rateLimitUntil === null
        ? null
        : {
            ...classifyAccessIssue({ httpStatus: 429, source: 'server_cooldown' }, this.now()),
            resumeAt: this.rateLimitUntil
          };
    this.epoch += 1;
    try {
      this.persist();
    } catch (error) {
      this.issue = previous;
      this.epoch -= 1;
      throw error;
    }
    if (!this.issue) {
      this.metrics.recoveries += 1;
      for (const listener of this.recoveryListeners) listener();
    }
    return true;
  }

  async waitForInteractiveVisit(signal) {
    for (;;) {
      if (signal?.aborted) throw abortError();
      if (this.probing) {
        await waitForRecovery(this.probeDone, signal);
        continue;
      }
      if (this.rateLimitUntil === null || this.now() >= this.rateLimitUntil) return;
      await this.sleep(Math.min(60000, this.rateLimitUntil - this.now()), signal);
    }
  }

  async waitForRateLimit(pending, signal) {
    const timer = new AbortController();
    const interrupt = () => timer.abort();
    const unsubscribe = this.subscribe(interrupt);
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      // Chunk long server delays. A new restriction supersedes this deadline immediately.
      while (pending === this.issue && !timer.signal.aborted && this.now() < pending.resumeAt) {
        await this.sleep(Math.min(60000, pending.resumeAt - this.now()), timer.signal);
      }
    } catch (error) {
      if (!timer.signal.aborted) throw error;
    } finally {
      unsubscribe();
      signal?.removeEventListener('abort', interrupt);
    }
  }

  async run(operation, { signal } = {}) {
    let transientRetried = false;
    let rateRetried = false;
    let probeIssue = null;
    for (;;) {
      if (signal?.aborted) throw abortError();
      if (this.probing && !rateRetried) {
        await waitForRecovery(this.probeDone, signal);
        continue;
      }
      if (this.issue) {
        if (
          this.issue.kind !== 'rate_limited' ||
          this.issue.requiresUserAction ||
          rateRetried ||
          this.probing
        ) {
          throw accessError(this.issue);
        }
        const pending = this.issue;
        const started = this.now();
        if (started < pending.resumeAt) await this.waitForRateLimit(pending, signal);
        this.metrics.cooldownMs += Math.max(
          0,
          this.now() - Math.max(started, this.cooldownAccountedThrough || started)
        );
        this.cooldownAccountedThrough = this.now();
        if (signal?.aborted) throw abortError();
        if (this.issue !== pending) continue;
        if (this.probing) throw accessError(pending);
        // Persist before taking the probe lock: a disk error must not strand waiters.
        pending.probeAttempted = true;
        try {
          this.persist();
        } catch (error) {
          pending.requiresUserAction = true;
          throw error;
        }
        this.probing = true;
        this.probeDone = new Promise((resolve) => {
          this.resolveProbe = resolve;
        });
        probeIssue = pending;
        rateRetried = true;
        this.issue = null;
      }
      const recoveriesBefore = this.metrics.recoveries;
      const abort = new AbortController();
      const cancel = () => abort.abort(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      const unsubscribe = this.subscribe((issue) => abort.abort(accessError(issue)));
      try {
        const value = await operation(abort.signal);
        // Some browser operations complete despite cancellation; discard that result.
        if (signal?.aborted) throw abortError();
        if (abort.signal.aborted) throw abort.signal.reason || abortError();
        this.assertAllowed();
        if (rateRetried) {
          this.rateLimitUntil = null;
          this.persist();
          this.metrics.recoveries += 1;
          for (const listener of this.recoveryListeners) listener();
        }
        return value;
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (error.status) {
          this.report({
            httpStatus: error.status,
            source: 'http',
            headers:
              error.headers ||
              (Number.isFinite(error.retryAfterMs)
                ? { 'Retry-After': String(Math.ceil(error.retryAfterMs / 1000)) }
                : {})
          });
        }
        if (this.probing && !rateRetried) {
          await waitForRecovery(this.probeDone, signal);
          continue;
        }
        if (
          !this.issue &&
          abort.signal.reason?.accessIssue?.kind === 'rate_limited' &&
          this.metrics.recoveries > recoveriesBefore
        )
          continue;
        if (!this.issue && error.accessIssue) this.recordIssue(error.accessIssue);
        if (this.issue) {
          if (this.issue.kind === 'rate_limited' && !this.issue.requiresUserAction && !rateRetried)
            continue;
          throw accessError(this.issue);
        }
        if (rateRetried) {
          this.report({ httpStatus: 429, source: 'recovery_probe_failed' });
          throw accessError(this.issue);
        }
        const transient =
          [502, 503, 504].includes(Number(error.status)) ||
          /ETIMEDOUT|ECONNRESET|ECONNABORTED|EAI_AGAIN|CDP_TIMEOUT/.test(String(error.code || ''));
        if (!transient || transientRetried) throw error;
        transientRetried = true;
        this.metrics.retryCount += 1;
        await this.sleep(1000 + Math.floor(this.random() * 1001), signal);
      } finally {
        unsubscribe();
        signal?.removeEventListener('abort', cancel);
        if (rateRetried) {
          try {
            if (signal?.aborted && !this.issue) {
              this.issue = { ...probeIssue, requiresUserAction: true };
              this.persist();
            }
          } finally {
            this.probing = false;
            this.resolveProbe?.();
            this.resolveProbe = null;
          }
        }
      }
    }
  }
}

function getCtripAccessController(userDataDir) {
  const root = path.resolve(userDataDir || 'state/edge-profile');
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  if (!controllers.has(key)) {
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
    controllers.set(
      key,
      new CtripAccessController({
        statePath: path.join(path.dirname(root), `ctrip-access-${hash}.json`)
      })
    );
  }
  return controllers.get(key);
}

module.exports = {
  POLICY_VERSION,
  CtripAccessController,
  getCtripAccessController,
  classifyAccessIssue,
  accessError,
  retryAfterMs,
  wait
};
