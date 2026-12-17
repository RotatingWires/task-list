/* Task rendering and actions: sort order and the course picker, edit (with due date and priority), subtasks, folding, move, and the Task Information metrics. */
import { $, $$, PRIMARY_STATUS_ACTION, PRIORITIES, api, cancelEdit, cancelMove, cancelSubtask, choiceMenu, clearDeepLink, confirmAction, currentCourse, currentListId, currentView, editDescription, editDialog, editForm, editTaskId, editTitle, editingItem, el, emptyState, findItemByDisplayId, formatDate, infoCancelled, infoCompleted, infoCreated, infoDescription, infoDialog, infoParentTask, infoParentTaskRow, infoReopened, infoStatus, infoTaskId, infoTitle, infoUniversalId, infoUpdated, jsonApi, lists, moveDialog, moveForm, moveListButton, moveListDropdown, moveListLabel, moveNote, moveSelectedTasks, moveTargetListId, moveTaskId, movingItem, newTaskForm, newTaskTitle, pendingDeepLinkDisplayId, relativeDay, scrollAndHighlightTask, setCurrentCourse, setCurrentView, setEditingItem, setMoveTargetListId, setMovingItem, setPendingDeepLinkDisplayId, setStatus, setSubtaskParent, setTasks, subtaskDescription, subtaskDialog, subtaskForm, subtaskParent, subtaskParentId, subtaskTitle, taskCount, taskList, tasks, toDateTimeInput, viewChoices } from './app.js';
import { bulkMoveItems, clearTaskSelection, configureTaskSelection, pruneTaskSelection, requestBulkAction, selectedSubtreeRoots, selectedTaskSummary, selectionMode, setBulkMoveItems, updateBulkToolbar } from './bulk.js';
import { currentList, refreshListCounts } from './lists.js';
import { closeViewMenu } from './ui.js';

const TASK_ACTION_HOLD_MS = 800;

const courseHeader = $('#courseHeader');
const courseFilterField = $('#courseFilterField');
const courseFilterButton = $('#courseFilter');
const courseFilter = choiceMenu(courseFilterButton, course => {
  clearTaskSelection();
  setCurrentCourse(course);
  renderTasks();
});
const editDue = $('#editDue');
const editCanvasNote = $('#editCanvasNote');
const editCanvasDate = $('#editCanvasDate');
let editPriorityValue = 0;
const editPriority = choiceMenu($('#editPriority'), value => {
  editPriorityValue = value;
  editPriority.show(value, PRIORITIES[value]);
});
editPriority.setChoices(PRIORITIES.map((label, value) => [value, label]).reverse());

// Tasks whose subtasks are folded away, by Universal ID (kept when a task moves to another list), saved in this browser.
const FOLDED_KEY = 'task-list-folded';
const folded = readFolded();

function readFolded() {
  try {
    return new Set(JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}

function toggleFolded(item) {
  if (folded.has(item.universalId)) folded.delete(item.universalId);
  else folded.add(item.universalId);
  try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...folded])); } catch {}
  renderTasks();
}

/** Scrolls to a task (and highlights it), first unfolding every task above it so its row is drawn. */
export function showTask(displayId, highlight = true) {
  const path = (function find(items, trail) {
    for (const item of items) {
      if (item.displayId === displayId) return trail;
      const found = find(item.subtasks ?? [], [...trail, item]);
      if (found) return found;
    }
    return null;
  })(tasks, []);
  if (path?.some(item => folded.delete(item.universalId))) {
    try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...folded])); } catch {}
    renderTasks();
  }
  scrollAndHighlightTask(displayId, highlight);
}

export async function loadTasks() {
  if (!currentListId) return;

  setStatus('Loading...');
  try {
    setTasks(await api(`/api/lists/${currentListId}/tasks`));
    renderTasks();
    setStatus('Ready');
    if (pendingDeepLinkDisplayId) {
      const displayId = pendingDeepLinkDisplayId;
      setPendingDeepLinkDisplayId(null);
      showTask(displayId, true);
    }
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
}

/** Whether the current list syncs with Canvas, which adds the Course column and the course picker. */
function isCanvasList() {
  return Boolean(currentList()?.canvas);
}

/**
 * The root tasks to show: the current view, narrowed to the chosen course on a Canvas list, High priority first, then
 * Open tasks by the nearest due date, then finished tasks by the latest due date (so a Canvas list's past assignments
 * read newest first), then tasks without a due date in the server's order (newest task first). Subtasks stay in their
 * own order.
 */
export function tasksForCurrentView() {
  let visible = tasks;
  if (currentView === 'open') visible = visible.filter(task => task.status === 'Open');
  else if (currentView === 'done') visible = visible.filter(task => task.status === 'Done');
  if (currentCourse && isCanvasList()) visible = visible.filter(task => task.canvas?.course === currentCourse);
  const group = task => !task.dueAt ? 2 : task.status === 'Open' ? 0 : 1;
  const byDue = (a, b) => group(a) === 0 ? Date.parse(a.dueAt) - Date.parse(b.dueAt)
    : group(a) === 1 ? Date.parse(b.dueAt) - Date.parse(a.dueAt) : 0;
  return visible.toSorted((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || group(a) - group(b) || byDue(a, b));
}

/** The course picker lists the courses of the current Canvas list's tasks, and is hidden for other lists. */
function updateCourseFilter() {
  const canvas = isCanvasList();
  courseFilterField.hidden = !canvas;
  courseHeader.hidden = !canvas;
  if (!canvas) return;
  const courses = [...new Set(tasks.map(task => task.canvas?.course).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (currentCourse && !courses.includes(currentCourse)) setCurrentCourse('');
  courseFilter.setChoices([['', 'All courses'], ...courses.map(course => [course, course])]);
  courseFilter.show(currentCourse, currentCourse || 'All courses');
  courseFilterButton.title = currentCourse; // A long course name is cut short in the box.
}

export function renderTasks() {
  updateCourseFilter();
  const visibleTasks = tasksForCurrentView();
  taskList.replaceChildren();
  emptyState.hidden = visibleTasks.length > 0;
  emptyState.textContent = (currentView === 'all' ? 'No tasks' : `No ${currentView} tasks`) + (currentCourse && isCanvasList() ? ` in ${currentCourse}.` : '.');

  for (const task of visibleTasks)
    appendTaskTree(task, 0);

  pruneTaskSelection();
  updateBulkToolbar();

  const open = tasks.filter(task => task.status === 'Open').length;
  const done = tasks.filter(task => task.status === 'Done').length;
  const cancelled = tasks.filter(task => task.status === 'Cancelled').length;
  const subtaskTotal = tasks.reduce((sum, task) => sum + countDescendants(task), 0);
  taskCount.textContent = `${open} open / ${done} done / ${cancelled} cancelled / ${tasks.length} tasks / ${subtaskTotal} subtasks`;
}

function appendTaskTree(item, depth) {
  taskList.append(createTaskRow(item, depth));
  if (folded.has(item.universalId)) return;
  for (const child of item.subtasks ?? [])
    appendTaskTree(child, depth + 1);
}

export function countDescendants(item) {
  return (item.subtasks ?? []).reduce((sum, child) => sum + 1 + countDescendants(child), 0);
}

function createDescriptionIndicator(item, sourceItems = tasks) {
  if (typeof item.description !== 'string' || !item.description.trim()) return null;

  const button = el('button', 'task-description-indicator');
  button.title = 'Has description — open Task Information';
  button.setAttribute('aria-label', `Open description for task #${item.displayId}`);

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = `
    <path d="M3.5 1.5h6l3 3v10h-9z" fill="none" stroke="currentColor"/>
    <path d="M9.5 1.5v3h3" fill="none" stroke="currentColor"/>
    <path d="M5.5 7h5M5.5 9.5h5M5.5 12h3.5" fill="none" stroke="currentColor"/>
  `;
  button.append(icon);

  button.addEventListener('click', event => {
    event.stopPropagation();
    openInfo(item, sourceItems, true);
  });

  return button;
}

function createTaskRow(item, depth) {
  const isSubtask = depth > 0;
  const row = el('tr');
  row.classList.add(`status-${item.status.toLowerCase()}`);
  if (isSubtask) row.classList.add('subtask-row');
  row.dataset.depth = String(depth);
  row.dataset.displayId = item.displayId;
  row.style.setProperty('--tree-indent', `${depth * 18}px`);
  row.style.setProperty('--row-indent', `${depth * 12}px`);

  const idCell = el('td');
  idCell.dataset.label = 'ID';

  const idButton = el('button', 'task-id-link', `#${item.displayId}`);
  idButton.title = `View information for ${isSubtask ? 'subtask' : 'task'} #${item.displayId}`;
  idButton.addEventListener('click', () => openInfo(item));
  idCell.append(idButton);

  const titleCell = el('td');
  titleCell.dataset.label = 'Task';
  titleCell.className = 'task-title';

  const titleContent = el('span', 'task-title-content');

  // A task with subtasks has an arrow that folds them away or shows them again.
  const childCount = countDescendants(item);
  if (childCount) {
    const isFolded = folded.has(item.universalId);
    const fold = el('button', 'task-fold');
    fold.type = 'button';
    fold.setAttribute('aria-expanded', String(!isFolded));
    fold.title = `${isFolded ? 'Show' : 'Hide'} ${childCount} subtask${childCount === 1 ? '' : 's'}`;
    fold.setAttribute('aria-label', `${fold.title} of task #${item.displayId}`);
    fold.append(el('span', `task-fold-arrow ${isFolded ? 'folded' : ''}`));
    fold.addEventListener('click', event => {
      event.stopPropagation();
      toggleFolded(item);
    });
    titleContent.append(fold);
  }

  const titleText = el('span', 'task-title-text');
  titleText.textContent = item.title;
  titleContent.append(titleText);

  const descriptionIndicator = createDescriptionIndicator(item);
  if (descriptionIndicator) titleContent.append(descriptionIndicator);

  if (isSubtask) {
    const tree = el('span', 'task-title-tree');

    const marker = el('span', 'task-tree-marker', '└─');

    tree.append(marker, titleContent);
    titleCell.append(tree);
  } else {
    titleCell.append(titleContent);
  }

  const courseCell = el('td');
  courseCell.dataset.label = 'Course';
  if (item.canvas) {
    const course = el('span', 'task-course', item.canvas.course);
    course.title = item.canvas.course;
    courseCell.append(course);
  }

  const dueCell = el('td', 'task-due');
  dueCell.dataset.label = 'Due';
  if (item.dueAt) {
    const due = new Date(item.dueAt);
    if (item.status === 'Open' && due < new Date()) dueCell.classList.add('overdue');
    dueCell.append(due.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
    const source = canvasDateSource(item);
    if (source !== 'Canvas' && source !== null) {
      const tag = el('span', 'date-tag', source === 'Edited' ? 'Edited' : 'Est.');
      tag.title = `Canvas says ${formatDate(item.canvas.canvasDueAt)}`;
      dueCell.append(tag);
    }
    dueCell.append(el('small', '', relativeDay(due)));
  }

  const priorityCell = el('td', `priority-${item.priority ?? 0}`, item.priority ? PRIORITIES[item.priority] : '');
  priorityCell.dataset.label = 'Priority';

  const statusCell = el('td');
  statusCell.dataset.label = 'Status';
  statusCell.textContent = item.status;

  const actionsCell = el('td');
  actionsCell.dataset.label = 'Actions';
  actionsCell.className = 'task-actions';
  // No Edit button: select the row to edit it.
  actionsCell.append(createTaskSplitAction(item));

  row.append(idCell, titleCell, ...(isCanvasList() ? [courseCell] : []), dueCell, priorityCell, statusCell, actionsCell);
  configureTaskSelection(row, item);
  // A click on a row opens Edit, like SpendTracker's entries; in selection mode it selects instead. A drag (to select
  // text and copy it) is not a click.
  let pressedAt = null;
  row.addEventListener('pointerdown', event => { pressedAt = [event.clientX, event.clientY]; });
  row.addEventListener('click', event => {
    const dragged = pressedAt && Math.hypot(event.clientX - pressedAt[0], event.clientY - pressedAt[1]) > 5;
    if (selectionMode || event.target.closest('button, a, input, select, textarea') || dragged) return;
    openEdit(item);
  });
  // A right-click on a row opens Add Subtask. Buttons and links, selection mode, and selected text (to copy it) keep
  // the browser's own menu.
  row.addEventListener('contextmenu', event => {
    if (selectionMode || event.target.closest('button, a, input, select, textarea')) return;
    if (String(window.getSelection?.() ?? '').trim()) return;
    event.preventDefault();
    closeTaskActionMenus();
    openSubtaskDialog(item);
  });
  return row;
}

export function closeTaskActionMenus(except = null) {
  for (const menu of $$('.task-action-dropdown:not([hidden])')) {
    if (menu === except) continue;
    menu.hidden = true;
    menu.closest('.task-split-group')?.querySelector('.task-action-arrow')
      ?.setAttribute('aria-expanded', 'false');
  }
}

function taskActionMenuButton(label, handler, disabled = false) {
  const button = el('button');
  button.disabled = disabled;
  button.setAttribute('role', 'menuitem');

  const spacer = el('span', 'menu-check');
  const text = el('span', 'menu-label');
  text.textContent = label;
  button.append(spacer, text);

  button.addEventListener('click', event => {
    event.stopPropagation();
    if (button.disabled) return;
    closeTaskActionMenus();
    handler();
  });
  return button;
}

function configureHoldAction(button, actionLabel, onActivate) {
  button.classList.add('hold-action');
  button.style.setProperty('--action-hold-duration', `${TASK_ACTION_HOLD_MS}ms`);
  button.title = `Hold for ${TASK_ACTION_HOLD_MS} ms to ${actionLabel.toLowerCase()}`;
  button.setAttribute('aria-label', `Hold ${actionLabel} for ${TASK_ACTION_HOLD_MS} milliseconds`);

  const progress = el('span', 'task-hold-progress');
  progress.setAttribute('aria-hidden', 'true');

  const label = el('span', 'task-hold-label');
  label.textContent = actionLabel;
  button.replaceChildren(progress, label);

  let timer = null;
  let activePointerId = null;
  let activeTouchId = null;
  let activated = false;
  let keyboardKey = null;

  function detachTouchEndGuards() {
    document.removeEventListener('touchend', handleDocumentTouchEnd, true);
    document.removeEventListener('touchcancel', handleDocumentTouchCancel, true);
  }

  function resetHold() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    activePointerId = null;
    activeTouchId = null;
    keyboardKey = null;
    button.classList.remove('is-holding');
    detachTouchEndGuards();
  }

  function finishHold() {
    timer = null;
    activated = true;
    detachTouchEndGuards();
    button.classList.add('is-holding');
    button.disabled = true;

    Promise.resolve(onActivate()).finally(() => {
      if (!button.isConnected) return;
      activated = false;
      button.disabled = false;
      resetHold();
    });
  }

  function startHold() {
    if (timer !== null || activated || button.disabled) return;
    button.classList.add('is-holding');
    timer = window.setTimeout(finishHold, TASK_ACTION_HOLD_MS);
  }

  function pointIsInside(clientX, clientY) {
    const rect = button.getBoundingClientRect();
    const slop = 8;
    return clientX >= rect.left - slop &&
      clientX <= rect.right + slop &&
      clientY >= rect.top - slop &&
      clientY <= rect.bottom + slop;
  }

  function findTouch(list, identifier) {
    for (const touch of list)
      if (touch.identifier === identifier) return touch;
    return null;
  }

  function handleDocumentTouchEnd(event) {
    if (activeTouchId === null || activated) return;
    const touch = findTouch(event.changedTouches, activeTouchId);
    if (!touch) return;

    event.preventDefault();
    event.stopPropagation();
    resetHold();
  }

  function handleDocumentTouchCancel(event) {
    if (activeTouchId === null || activated) return;
    event.preventDefault();
    resetHold();
  }

  // Mobile touch handling is guarded at the document capture phase so a
  // quick release always cancels the timer even if the browser retargets
  // the touch away from the button.
  button.addEventListener('touchstart', event => {
    if (event.touches.length !== 1 || activated) return;
    const touch = event.changedTouches[0];
    if (!touch) return;

    event.preventDefault();
    event.stopPropagation();
    activeTouchId = touch.identifier;
    document.addEventListener('touchend', handleDocumentTouchEnd, { capture: true, passive: false });
    document.addEventListener('touchcancel', handleDocumentTouchCancel, { capture: true, passive: false });
    startHold();
  }, { passive: false });

  button.addEventListener('touchmove', event => {
    if (activeTouchId === null || activated) return;
    const touch = findTouch(event.touches, activeTouchId);
    if (!touch) return;

    event.preventDefault();
    if (!pointIsInside(touch.clientX, touch.clientY)) resetHold();
  }, { passive: false });

  // Pointer events cover mouse and pen. Touch pointers are deliberately
  // ignored because the guarded touch path above owns mobile behavior.
  button.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch') return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    event.preventDefault();
    event.stopPropagation();
    activePointerId = event.pointerId;
    button.setPointerCapture?.(event.pointerId);
    startHold();
  });

  button.addEventListener('pointermove', event => {
    if (event.pointerId !== activePointerId || activated) return;
    if (!pointIsInside(event.clientX, event.clientY)) resetHold();
  });

  button.addEventListener('pointerup', event => {
    if (event.pointerId !== activePointerId) return;
    event.preventDefault();
    event.stopPropagation();
    if (!activated) resetHold();
    else activePointerId = null;
  });

  button.addEventListener('pointercancel', () => {
    if (!activated) resetHold();
  });
  button.addEventListener('lostpointercapture', () => {
    if (!activated) resetHold();
  });

  // A held action is never allowed to come from click activation.
  // stopImmediatePropagation also blocks any compatibility/synthetic click
  // listener that a mobile browser may try to run on this same button.
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  button.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (event.repeat || keyboardKey) return;
    keyboardKey = event.key;
    startHold();
  });

  button.addEventListener('keyup', event => {
    if (event.key !== keyboardKey) return;
    event.preventDefault();
    if (!activated) resetHold();
    else keyboardKey = null;
  });

  button.addEventListener('blur', () => {
    if (!activated) resetHold();
  });
}

function createTaskSplitAction(item) {
  const [primaryLabel, primaryStatus] = PRIMARY_STATUS_ACTION[item.status] ?? ['Edit', null];

  const activatePrimary = () => {
    closeTaskActionMenus();
    if (primaryStatus) return updateItem(item, { status: primaryStatus });
    openEdit(item);
    return null;
  };

  const actions = [['Add Subtask', () => openSubtaskDialog(item)]];
  if (item.status !== 'Cancelled') actions.push(['Cancel', () => updateItem(item, { status: 'Cancelled' })]);
  actions.push(['Move...', () => openMove(item), lists.length <= 1], ['Delete', () => deleteItem(item)]);
  const group = createSplitAction(primaryLabel, activatePrimary, actions,
    `More actions for task #${item.displayId}`, Boolean(primaryStatus));

  // Priority, highest first, so a task can be moved up the list without opening Edit.
  const separator = el('div', 'menu-separator');
  separator.setAttribute('role', 'separator');
  const heading = el('div', 'menu-heading', 'Priority');
  heading.setAttribute('role', 'presentation');
  const choices = PRIORITIES.map((label, priority) => {
    const button = taskActionMenuButton(label, () => updateItem(item, { priority }));
    button.setAttribute('role', 'menuitemradio');
    button.setAttribute('aria-checked', priority === (item.priority ?? 0) ? 'true' : 'false');
    button.firstElementChild.textContent = priority === (item.priority ?? 0) ? '•' : '';
    return button;
  }).reverse();
  group.querySelector('.task-action-dropdown').append(separator, heading, ...choices);
  return group;
}

export function createSplitAction(primaryLabel, activatePrimary, actions, menuLabel, hold = true, disabled = false) {
  const group = el('div', 'task-split-group');

  const primary = el('button');
  primary.textContent = primaryLabel;
  primary.classList.add('task-primary-action');
  primary.disabled = disabled;

  if (hold) configureHoldAction(primary, primaryLabel, activatePrimary);
  else primary.addEventListener('click', activatePrimary);

  const arrow = el('button', 'task-action-arrow', '▼');
  arrow.title = 'More actions';
  arrow.setAttribute('aria-label', menuLabel);
  arrow.disabled = disabled;
  arrow.setAttribute('aria-haspopup', 'menu');
  arrow.setAttribute('aria-expanded', 'false');

  const menu = el('div', 'menu-dropdown task-action-dropdown');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  menu.append(...actions.map(([label, handler, unavailable]) => taskActionMenuButton(label, handler, unavailable)));

  arrow.addEventListener('click', event => {
    event.stopPropagation();
    const opening = menu.hidden;
    closeTaskActionMenus(menu);
    menu.hidden = !opening;
    arrow.setAttribute('aria-expanded', opening ? 'true' : 'false');
  });

  group.append(primary, arrow, menu);
  return group;
}

document.addEventListener('click', event => {
  if (!event.target.closest('.task-split-group')) closeTaskActionMenus();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeTaskActionMenus();
});

newTaskForm.addEventListener('submit', async event => {
  event.preventDefault();
  const title = newTaskTitle.value.trim();
  if (!title || !currentListId) return;

  setStatus('Adding task...');
  try {
    const created = await jsonApi(`/api/lists/${currentListId}/tasks`, 'POST', { title, description: '' });
    newTaskTitle.value = '';
    setCurrentView('open');
    updateViewMenu();
    tasks.unshift(created);
    renderTasks();
    setStatus('Ready');
    await refreshListCounts();
    newTaskTitle.focus();
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
});

export function itemEndpoint(item) {
  return `/api/lists/${item.listId}/items/${encodeURIComponent(item.displayId)}`;
}

/*
 * Adding, deleting, and moving change the task list in the browser from the server's answer instead of loading the
 * whole list again. The server orders root tasks newest first and subtasks oldest first, so a new task goes on top
 * and a new subtask at the end of its parent. Anything unexpected falls back to loading the list.
 */
function findItemSlot(items, universalId) {
  for (const [index, item] of items.entries()) {
    if (item.universalId === universalId) return { items, index, item };
    const found = findItemSlot(item.subtasks ?? [], universalId);
    if (found) return found;
  }
  return null;
}

async function removeItemLocally(universalId) {
  const slot = findItemSlot(tasks, universalId);
  if (!slot) return loadTasks();
  slot.items.splice(slot.index, 1);
  renderTasks();
  setStatus('Ready');
}

export function applyUpdatedItem(items, updatedItem) {
  for (const item of items) {
    if (item.universalId === updatedItem.universalId) {
      const subtasks = item.subtasks ?? [];
      Object.assign(item, updatedItem);
      item.subtasks = subtasks;
      return true;
    }
    if (applyUpdatedItem(item.subtasks ?? [], updatedItem)) return true;
  }
  return false;
}

async function updateItem(item, changes) {
  setStatus(`Updating #${item.displayId}...`);
  try {
    const updatedItem = await jsonApi(itemEndpoint(item), 'PATCH', changes);
    if (!applyUpdatedItem(tasks, updatedItem)) {
      await loadTasks();
      return;
    }
    renderTasks();
    setStatus('Ready');
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
}

/**
 * Where a Canvas task's due date comes from: 'Canvas' (the feed's date), 'Estimated' (the feed's date was moved forward
 * from an earlier year), or 'Edited' (set in TaskList, so syncs leave it alone); null for other tasks.
 */
function canvasDateSource(item) {
  if (!item.canvas) return null;
  if (item.dueAt !== item.canvas.syncedDueAt) return 'Edited';
  return item.canvas.syncedDueAt === item.canvas.canvasDueAt ? 'Canvas' : 'Estimated';
}

function openEdit(item) {
  setEditingItem(item);
  editTaskId.textContent = `#${item.displayId}`;
  editTitle.value = item.title;
  editDescription.value = item.description ?? '';
  editDue.value = toDateTimeInput(item.dueAt);
  editDue.dataset.initial = editDue.value;
  editPriorityValue = item.priority ?? 0;
  editPriority.show(editPriorityValue, PRIORITIES[editPriorityValue]);
  const source = canvasDateSource(item);
  editCanvasNote.hidden = !item.canvas;
  editCanvasNote.textContent = !item.canvas ? ''
    : `From Canvas (${item.canvas.course}). Canvas says it is due ${formatDate(item.canvas.canvasDueAt)}.`
      + (source === 'Estimated' ? ' That date looks copied from an earlier year, so TaskList moved it forward.' : '')
      + (source === 'Edited' ? ' You changed the due date, so syncs leave it alone.' : '');
  editCanvasDate.hidden = !item.canvas;
  editCanvasDate.disabled = source !== 'Edited';
  editDialog.showModal();
  editTitle.focus();
  editTitle.select();
}

editForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (editingItem === null) return;

  const title = editTitle.value.trim();
  if (!title) return;

  const item = editingItem;
  const changes = { title, description: editDescription.value.trim(), priority: editPriorityValue };
  // The box shows minutes only, so the due date is sent only when it was changed: an untouched Canvas date keeps its
  // exact value and keeps following Canvas.
  if (editDue.value !== editDue.dataset.initial) changes.dueAt = editDue.value ? new Date(editDue.value).toISOString() : '';
  editDialog.close();
  setEditingItem(null);
  await updateItem(item, changes);
});

editCanvasDate.addEventListener('click', async () => {
  const item = editingItem;
  if (!item) return;
  editDialog.close();
  setEditingItem(null);
  setStatus(`Updating #${item.displayId}...`);
  try {
    const updatedItem = await api(`${itemEndpoint(item)}/canvas-date`, { method: 'POST' });
    if (!applyUpdatedItem(tasks, updatedItem)) await loadTasks();
    else renderTasks();
    setStatus('Ready');
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
});

cancelEdit.addEventListener('click', () => {
  setEditingItem(null);
});

function openSubtaskDialog(parent) {
  setSubtaskParent(parent);
  subtaskParentId.textContent = `#${parent.displayId} - ${parent.title}`;
  subtaskTitle.value = '';
  subtaskDescription.value = '';
  subtaskDialog.showModal();
  subtaskTitle.focus();
}

subtaskForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!subtaskParent) return;

  const title = subtaskTitle.value.trim();
  if (!title) return;

  const parent = subtaskParent;
  const description = subtaskDescription.value.trim();
  subtaskDialog.close();
  setSubtaskParent(null);

  setStatus(`Adding subtask to #${parent.displayId}...`);
  try {
    const created = await jsonApi(`/api/lists/${parent.listId}/items/${encodeURIComponent(parent.displayId)}/subtasks`, 'POST', { title, description });
    const slot = parent.listId === currentListId ? findItemSlot(tasks, parent.universalId) : null;
    if (!slot) {
      await loadTasks();
      return;
    }
    (slot.item.subtasks ??= []).push(created);
    renderTasks();
    setStatus('Ready');
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
});

cancelSubtask.addEventListener('click', () => {
  setSubtaskParent(null);
});

function closeMoveListMenu() {
  moveListDropdown.hidden = true;
  moveListButton.setAttribute('aria-expanded', 'false');
}

function setMoveTargetList(listId) {
  setMoveTargetListId(Number(listId));
  const selectedList = lists.find(list => list.id === moveTargetListId);
  moveListLabel.textContent = selectedList?.name ?? 'Choose a list';

  for (const option of moveListDropdown.querySelectorAll('[data-list-id]')) {
    const selected = Number(option.dataset.listId) === moveTargetListId;
    option.setAttribute('aria-checked', selected ? 'true' : 'false');
  }
}

function renderMoveListChoices(destinations) {
  moveListDropdown.replaceChildren();
  for (const list of destinations) {
    const option = el('button');
    option.setAttribute('role', 'menuitemradio');
    option.dataset.listId = String(list.id);

    const check = el('span', 'menu-check');
    const label = el('span', 'menu-label');
    label.textContent = list.name;
    label.title = list.description || list.name;
    option.append(check, label);
    option.addEventListener('click', event => {
      event.stopPropagation();
      setMoveTargetList(list.id);
      closeMoveListMenu();
      moveListButton.focus();
    });
    moveListDropdown.append(option);
  }

  setMoveTargetList(destinations[0]?.id ?? null);
}

export function openMove(item, bulkItems = null) {
  const destinations = lists.filter(list => list.id !== item.listId);
  if (!destinations.length) {
    setStatus('Create another list before moving tasks.');
    return;
  }

  setMovingItem(item);
  setBulkMoveItems(bulkItems);
  moveDialog.querySelector('.dialog-title').textContent = bulkItems ? 'Move Selected Tasks' : 'Move Task';
  moveTaskId.textContent = bulkItems ? `Selected tasks: ${bulkItems.length}` : `Task #${item.displayId} — ${item.title}`;
  moveSelectedTasks.hidden = !bulkItems;
  moveSelectedTasks.textContent = bulkItems ? selectedTaskSummary(bulkItems) : '';
  renderMoveListChoices(destinations);

  if (bulkItems) {
    const affected = selectedSubtreeRoots(bulkItems).reduce((sum, root) => sum + 1 + countDescendants(root), 0);
    moveNote.textContent = `${affected} tasks/subtasks will move, including descendants. Selected tasks will receive new task IDs in the destination list. Universal IDs, status, dates, titles, descriptions, and child numbering are preserved. Selected subtasks become top-level tasks unless an ancestor is selected. You will confirm the move next.`;
  } else {
    const descendants = countDescendants(item);
    const subtreeText = descendants > 0
      ? ` This will also move ${descendants} descendant subtask${descendants === 1 ? '' : 's'} with it.`
      : '';
    const rootText = item.isSubtask
      ? ' It will become a top-level task in the destination list.'
      : '';
    moveNote.textContent = `The moved task will receive the destination list's next task ID. Its Universal ID, status, dates, title, description, and child numbering are preserved.${rootText}${subtreeText}`;
  }

  moveDialog.showModal();
  moveListButton.focus();
}

moveListButton.addEventListener('click', event => {
  event.stopPropagation();
  const willOpen = moveListDropdown.hidden;
  closeMoveListMenu();
  moveListDropdown.hidden = !willOpen;
  moveListButton.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
});

moveForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!movingItem) return;

  const targetListId = Number(moveTargetListId);
  const targetList = lists.find(list => list.id === targetListId);
  if (!targetList || targetListId === movingItem.listId) return;

  const item = movingItem;
  if (bulkMoveItems) {
    const selected = bulkMoveItems;
    moveDialog.close();
    setMovingItem(null);
    setBulkMoveItems(null);
    setMoveTargetListId(null);
    await requestBulkAction('move', targetListId, selected);
    return;
  }
  setStatus(`Moving #${item.displayId} to ${targetList.name}...`);
  try {
    const result = await jsonApi(`${itemEndpoint(item)}/move`, 'POST', { targetListId });
    moveDialog.close();
    setMovingItem(null);
    setMoveTargetListId(null);
    await Promise.all([removeItemLocally(item.universalId), refreshListCounts()]);
    setStatus(`Moved Universal ID ${result.universalId} to ${targetList.name} as #${result.displayId}.`);
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
});

cancelMove.addEventListener('click', () => {
  closeMoveListMenu();
  setMovingItem(null);
  setBulkMoveItems(null);
  setMoveTargetListId(null);
});

moveDialog.addEventListener('close', closeMoveListMenu);
document.addEventListener('click', event => {
  if (!event.target.closest('.move-list-menu')) closeMoveListMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeMoveListMenu();
});

export function flattenTaskItems(items, output = []) {
  for (const item of items) {
    output.push(item);
    flattenTaskItems(item.subtasks ?? [], output);
  }
  return output;
}

function taskInfoHierarchy(item, sourceItems) {
  const all = flattenTaskItems(sourceItems);
  const prefix = `${item.displayId}.`;
  const rootDisplayId = String(item.displayId).split('.')[0];
  return {
    directChildren: all.filter(candidate => candidate.parentDisplayId === item.displayId).length,
    descendants: all.filter(candidate => candidate.displayId.startsWith(prefix)).length,
    siblings: all.filter(candidate => candidate.parentDisplayId === item.parentDisplayId && candidate.universalId !== item.universalId).length,
    rootTreeSize: all.filter(candidate => candidate.displayId === rootDisplayId || candidate.displayId.startsWith(`${rootDisplayId}.`)).length
  };
}

function parseInfoDate(value) {
  if (!value || value === 'Unknown') return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const [, year, month, day] = dateOnly;
    const date = new Date(Number(year), Number(month) - 1, Number(day));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function hasInfoClockTime(value) {
  return typeof value === 'string' && /T\d{2}:\d{2}/.test(value);
}

function formatInfoDuration(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (ms < hour) return `${Math.max(1, Math.round(ms / minute))} min`;
  if (ms < day) return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(ms / hour)} hr`;
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(ms / day)} days`;
}

function taskInfoTerminalDuration(item) {
  if (!hasInfoClockTime(item.createdAt)) return null;
  const created = parseInfoDate(item.createdAt);
  const terminalRaw = item.status === 'Done'
    ? item.completedAt
    : item.status === 'Cancelled'
      ? item.cancelledAt
      : null;
  if (!created || !hasInfoClockTime(terminalRaw)) return null;
  const terminal = parseInfoDate(terminalRaw);
  if (!terminal) return null;
  const ms = terminal - created;
  return ms >= 0 ? ms : null;
}

let infoDescriptionHighlightTimer = null;

function setInfoDescriptionHighlight(enabled) {
  if (infoDescriptionHighlightTimer !== null) {
    clearTimeout(infoDescriptionHighlightTimer);
    infoDescriptionHighlightTimer = null;
  }

  const label = infoDescription.previousElementSibling;
  label?.classList.remove('info-description-highlight');
  infoDescription.classList.remove('info-description-highlight');

  if (!enabled) return;

  void infoDescription.offsetWidth;
  label?.classList.add('info-description-highlight');
  infoDescription.classList.add('info-description-highlight');
  infoDescriptionHighlightTimer = window.setTimeout(() => {
    label?.classList.remove('info-description-highlight');
    infoDescription.classList.remove('info-description-highlight');
    infoDescriptionHighlightTimer = null;
  }, 3200);
}

export function openInfo(item, sourceItems = tasks, highlightDescription = false) {
  infoTaskId.textContent = `#${item.displayId}`;

  if (item.parentDisplayId) {
    const parent = findItemByDisplayId(sourceItems, item.parentDisplayId);
    infoParentTask.textContent = parent
      ? `#${parent.displayId} — ${parent.title}`
      : `#${item.parentDisplayId}`;
    infoParentTaskRow.hidden = false;
  } else {
    infoParentTask.textContent = '';
    infoParentTaskRow.hidden = true;
  }

  const hierarchy = taskInfoHierarchy(item, sourceItems);
  const createdDate = parseInfoDate(item.createdAt);

  infoUniversalId.textContent = String(item.universalId);
  infoTitle.textContent = item.title;
  infoDescription.textContent = item.description || '—';
  infoStatus.textContent = item.status;
  $('#infoPriority').textContent = PRIORITIES[item.priority ?? 0];
  $('#infoDue').textContent = formatDate(item.dueAt);
  for (const row of $$('#infoDialog [data-canvas-info]')) row.hidden = !item.canvas;
  if (item.canvas) {
    $('#infoCourse').textContent = item.canvas.course;
    $('#infoCanvasDate').textContent = formatDate(item.canvas.canvasDueAt);
    $('#infoDateSource').textContent = { Canvas: 'Canvas', Estimated: 'Estimated from an earlier year', Edited: 'Edited by you' }[canvasDateSource(item)];
    const link = $('#infoCanvasLink');
    if (item.canvas.url) {
      const anchor = el('a', '', 'Open in Canvas');
      anchor.href = item.canvas.url;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      link.replaceChildren(anchor);
    } else link.textContent = '—';
  }
  $('#infoType').textContent = item.parentDisplayId ? 'Subtask' : 'Root task';
  $('#infoNestingDepth').textContent = String(Math.max(0, String(item.displayId).split('.').length - 1));
  $('#infoDirectChildren').textContent = hierarchy.directChildren.toLocaleString();
  $('#infoDescendants').textContent = hierarchy.descendants.toLocaleString();
  $('#infoSiblings').textContent = hierarchy.siblings.toLocaleString();
  $('#infoRootTreeSize').textContent = hierarchy.rootTreeSize.toLocaleString();
  infoCreated.textContent = formatDate(item.createdAt);
  $('#infoCurrentAge').textContent = item.status === 'Open' && createdDate
    ? formatInfoDuration(Date.now() - createdDate.getTime())
    : '—';
  $('#infoTerminalTime').textContent = formatInfoDuration(taskInfoTerminalDuration(item));
  infoUpdated.textContent = formatDate(item.updatedAt);
  infoCompleted.textContent = formatDate(item.completedAt);
  infoCancelled.textContent = formatDate(item.cancelledAt);
  infoReopened.textContent = formatDate(item.reopenedAt);
  setInfoDescriptionHighlight(false);
  infoDialog.showModal();
  setInfoDescriptionHighlight(highlightDescription);
}

infoDialog.addEventListener('close', () => setInfoDescriptionHighlight(false));

async function deleteItem(item) {
  const subtaskCount = countDescendants(item);
  const detailParts = [item.title];
  if (subtaskCount > 0)
    detailParts.push(`This will also delete ${subtaskCount} descendant subtask${subtaskCount === 1 ? '' : 's'}.`);
  detailParts.push('Recorded task history is preserved for Stats.');

  const confirmed = await confirmAction({
    title: item.isSubtask ? 'Delete Subtask' : 'Delete Task',
    message: `Delete ${item.isSubtask ? 'subtask' : 'task'} #${item.displayId}?`,
    detail: detailParts.join('\n\n'),
    confirmLabel: 'Delete'
  });
  if (!confirmed) return;

  setStatus(`Deleting #${item.displayId}...`);
  try {
    await api(itemEndpoint(item), { method: 'DELETE' });
    await Promise.all([removeItemLocally(item.universalId), refreshListCounts()]);
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
}

export function setView(view) {
  clearTaskSelection();
  clearDeepLink();
  setCurrentView(view);
  updateViewMenu();
  renderTasks();
  closeViewMenu();
}

export function updateViewMenu() {
  for (const choice of viewChoices) {
    const selected = choice.dataset.view === currentView;
    choice.setAttribute('aria-checked', selected ? 'true' : 'false');
    choice.querySelector('.menu-check').textContent = selected ? '•' : '';
  }
}
