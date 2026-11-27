/* File > Automatic Backups...: the schedule, server folder, and number kept for automatic backup ZIPs, the same in every app. */
import { $, api, appWindow, el, jsonApi, setStatus } from './app.js';
import { closeFileMenu } from './ui.js';

const dialog = $('#autoBackupDialog');
const form = $('#autoBackupForm');
const enabledBox = $('#autoBackupEnabled');
const frequencyButton = $('#autoBackupFrequency');
const dayButton = $('#autoBackupDay');
const dayField = $('#autoBackupDayField');
const timeBox = $('#autoBackupTime');
const timeLabel = $('#autoBackupTimeLabel');
const folderBox = $('#autoBackupFolder');
const keepBox = $('#autoBackupKeep');
const statusLine = $('#autoBackupStatus');
const errorLine = $('#autoBackupError');
const timeZoneText = $('#autoBackupTimeZone');
const runButton = $('#autoBackupRun');
const cancelButton = $('#autoBackupCancel');
const saveButton = $('#autoBackupSave');

const FREQUENCIES = [['hourly', 'Every hour'], ['daily', 'Every day'], ['weekly', 'Every week']];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((name, day) => [day, name]);
let frequency = 'daily';
let day = 0;
let busy = false;

/** A retro-select button and its menu of radio items; picking one calls choose(value). */
function choiceMenu(button, choices, choose) {
  const menu = button.nextElementSibling;
  const close = () => {
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  };
  for (const [value, label] of choices) {
    const item = el('button');
    item.setAttribute('role', 'menuitemradio');
    item.dataset.value = String(value);
    item.append(el('span', 'menu-check'), el('span', 'menu-label', label));
    item.addEventListener('click', event => {
      event.stopPropagation();
      choose(value);
      close();
      button.focus();
    });
    menu.append(item);
  }
  button.addEventListener('click', event => {
    event.stopPropagation();
    const willOpen = menu.hidden;
    menu.hidden = !willOpen;
    button.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  });
  document.addEventListener('click', event => { if (!button.parentElement.contains(event.target)) close(); });
  dialog.addEventListener('close', close);
  return (value, label) => {
    button.firstElementChild.textContent = label;
    for (const item of menu.children) {
      const checked = item.dataset.value === String(value);
      item.setAttribute('aria-checked', checked ? 'true' : 'false');
      item.firstElementChild.textContent = checked ? '•' : '';
    }
  };
}

const showFrequency = choiceMenu(frequencyButton, FREQUENCIES, value => setFrequency(value));
const showDay = choiceMenu(dayButton, DAYS, value => {
  day = value;
  showDay(day, DAYS[day][1]);
});

function setFrequency(value) {
  frequency = value;
  showFrequency(value, FREQUENCIES.find(([key]) => key === value)[1]);
  dayField.hidden = value !== 'weekly';
  timeLabel.textContent = value === 'hourly' ? 'Time (only the minutes are used)' : 'Time';
}

function formatTime(value) {
  return value ? new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

function showState(state) {
  enabledBox.checked = state.enabled;
  setFrequency(state.frequency);
  day = state.day;
  showDay(day, DAYS[day][1]);
  timeBox.value = state.time;
  folderBox.value = state.folder;
  keepBox.value = String(state.keep);
  timeZoneText.textContent = state.timeZone ? ` (${state.timeZone})` : '';
  const lines = [];
  if (state.lastSuccessAt) lines.push(`Last backup: ${state.lastFile}, ${formatTime(state.lastSuccessAt)}.`);
  else lines.push('No automatic backup has been saved yet.');
  if (state.nextRunAt) lines.push(`Next backup: ${formatTime(state.nextRunAt)}.`);
  else lines.push('Automatic backups are off.');
  statusLine.textContent = lines.join('\n');
  errorLine.textContent = state.lastError ?? '';
}

function setBusy(value) {
  busy = value;
  for (const control of [runButton, cancelButton, saveButton]) control.disabled = value;
  appWindow.inert = value;
}

export async function openAutoBackup() {
  closeFileMenu();
  errorLine.textContent = '';
  try {
    showState(await api('/api/auto-backup', { cache: 'no-store' }));
  } catch (error) {
    setStatus(`Automatic backups: ${error.message}`);
    return;
  }
  dialog.showModal();
  enabledBox.focus();
}

dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });

function saveSettings() {
  return jsonApi('/api/auto-backup', 'PUT', {
    enabled: enabledBox.checked, frequency, day, time: timeBox.value, folder: folderBox.value, keep: Number(keepBox.value)
  }, false);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  errorLine.textContent = '';
  try {
    const state = await saveSettings();
    dialog.close();
    setStatus(state.enabled ? `Automatic backups saved. Next backup: ${formatTime(state.nextRunAt)}.` : 'Automatic backups are off.');
  } catch (error) {
    errorLine.textContent = error.message;
  } finally {
    setBusy(false);
  }
});

// Saves what the dialog shows first, so Back Up Now tests the folder you just typed.
runButton.addEventListener('click', async () => {
  if (busy || !form.reportValidity()) return;
  setBusy(true);
  errorLine.textContent = '';
  statusLine.textContent = 'Saving a backup...';
  try {
    await saveSettings();
    showState(await api('/api/auto-backup/run', { method: 'POST', timeout: 0 }, false));
  } catch (error) {
    statusLine.textContent = '';
    errorLine.textContent = error.message;
  } finally {
    setBusy(false);
  }
});
