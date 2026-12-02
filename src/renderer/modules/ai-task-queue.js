import { bumpAiTaskQueueCounter, state } from './state.js';
import { formatAiTemplateLabel } from './ai-task-console.js';

/**
 * @typedef {import('../../shared/contracts').TemplateRecord} TemplateRecord
 * @typedef {import('../../shared/contracts').AiTaskKind} AiTaskKind
 * @typedef {import('../../shared/contracts').AiTaskConsoleState} AiTaskConsoleState
 * @typedef {import('../../shared/contracts').AiTaskQueueItem} AiTaskQueueItem
 * @typedef {import('../../shared/contracts').AiListFilters} AiListFilters
 * @typedef {import('../../shared/contracts').AiListUrlFilters} AiListUrlFilters
 */

/**
 * @returns {AiTaskConsoleState}
 */
export function createEmptyTaskConsole() {
  return {
    submitted: false,
    template: null,
    templateLabel: '',
    hotelUrl: '',
    taskId: '',
    startedAt: '',
    endedAt: '',
    result: null,
    collectResult: null,
    error: null,
    reply: '',
    taskKind: 'collect'
  };
}

/**
 * @returns {AiTaskQueueItem|null}
 */
export function getRunningQueueTask() {
  return (state.aiTaskQueue || []).find((task) => task.status === 'running') || null;
}

/**
 * @returns {AiTaskQueueItem|null}
 */
export function getSelectedQueueTask() {
  const selectedId = String(state.aiSelectedQueueTaskId || '');
  return (state.aiTaskQueue || []).find((task) => String(task.id) === selectedId) || null;
}

/**
 * @param {string|undefined|null} taskId
 * @returns {AiTaskQueueItem|null}
 */
export function findQueueTaskByBackendTaskId(taskId) {
  const id = String(taskId || '');
  if (!id) return null;
  return (state.aiTaskQueue || []).find((task) => String(task.backendTaskId || '') === id) || null;
}

/**
 * @param {TemplateRecord|null} template
 * @param {string} url
 * @param {AiListFilters} [listFilters]
 * @param {AiListUrlFilters} [listUrlFilters]
 * @param {AiTaskKind} [taskKind]
 * @param {{inputMode?: 'url'|'address'|string, addressQuery?: string, collectionPolicy?: import('../../shared/contracts').AiCollectionPolicy}} [options]
 * @returns {AiTaskQueueItem}
 */
export function createQueueTask(
  template,
  url,
  listFilters = {},
  listUrlFilters = {},
  taskKind = 'collect',
  options = {}
) {
  const queueIndex = bumpAiTaskQueueCounter();
  const displayIndex = String(queueIndex).padStart(2, '0');
  const isRefresh = taskKind === 'refresh-data';
  const inputMode = options.inputMode === 'address' ? 'address' : 'url';
  const addressQuery = String(options.addressQuery || '').trim();
  const baseTitle = isRefresh ? '更新整个程序目前的宾馆数据' : formatAiTemplateLabel(template);
  const title =
    !isRefresh && inputMode === 'address' && addressQuery
      ? `${baseTitle} · ${addressQuery}`
      : baseTitle;
  return {
    id: `queue-${Date.now()}-${queueIndex}`,
    displayIndex,
    url,
    templateId: isRefresh ? '' : String(template.id ?? ''),
    templateName: isRefresh ? '' : template.name || '',
    templateLabel: baseTitle,
    title,
    template,
    inputMode,
    addressQuery,
    listFilters,
    listUrlFilters,
    collectionPolicy:
      options.collectionPolicy && typeof options.collectionPolicy === 'object'
        ? { ...options.collectionPolicy }
        : {},
    taskKind,
    status: 'waiting',
    currentStep: '',
    createdAt: new Date().toISOString(),
    startedAt: '',
    finishedAt: '',
    backendTaskId: '',
    errorMessage: '',
    resultSummary: '',
    events: [],
    console: createEmptyTaskConsole(),
    cancelNoticeShown: false
  };
}

// The manifest and quotes belong to the collector. Keep only the input needed
// to offer the explicit Resume action after the desktop process exits.
export function saveQueueCheckpoint(task, folder, needsLogin = false) {
  if (!folder || !/^[a-zA-Z0-9_-]{1,160}$/.test(task.resumeTaskId || '')) return;
  const {
    resumeTaskId,
    url,
    inputMode,
    addressQuery,
    listFilters,
    listUrlFilters,
    collectionPolicy,
    taskKind,
    backendTaskId
  } = task;
  const template = { id: task.templateId, name: task.templateName };
  try {
    window.localStorage?.setItem(
      queueCheckpointPrefix(folder) + resumeTaskId,
      JSON.stringify({
        resumeTaskId,
        template,
        url,
        inputMode,
        addressQuery,
        listFilters,
        listUrlFilters,
        collectionPolicy,
        taskKind,
        needsLogin,
        backendTaskId
      })
    );
  } catch (error) {
    console.warn('无法保存任务队列的恢复入口', error.message);
  }
}

function queueCheckpointPrefix(folder) {
  return 'hotel-collection-progress/' + encodeURIComponent(folder) + '/';
}

export function forgetQueueCheckpoint(task) {
  if (!task?.checkpointFolder || !task.resumeTaskId) return;
  try {
    window.localStorage?.removeItem(
      queueCheckpointPrefix(task.checkpointFolder) + task.resumeTaskId
    );
  } catch (error) {
    console.warn('无法清除任务队列的恢复入口', error.message);
  }
}

export function readQueueCheckpoints(folder) {
  if (!folder) return [];
  const entries = [];
  const prefix = queueCheckpointPrefix(folder);
  const storage = window.localStorage;
  for (let i = 0; storage && i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    try {
      const entry = JSON.parse(storage.getItem(key));
      if (
        entry?.template &&
        /^[a-zA-Z0-9_-]{1,160}$/.test(entry.resumeTaskId) &&
        prefix + entry.resumeTaskId === key
      )
        entries.push(entry);
    } catch (error) {
      console.warn('无法读取任务队列的恢复入口', error.message);
    }
  }
  return entries;
}
