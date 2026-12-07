const assignmentLabels = {
  marketing: 'مارکتینگ پلن',
  'mini-course': 'طراحی مینی‌دوره',
  business: 'بیزینس پلن',
  'business-model': 'بوم مدل کسب‌وکار · پاورپوینت'
};
const assignmentSea = document.querySelector('#assignmentCards');
const assignmentSwimmer = document.querySelector('#assignmentSwimmer');
const assignmentDialog = document.querySelector('#assignmentDialog');
const assignmentFileList = document.querySelector('#assignmentFileList');
const assignmentContent = document.querySelector('#assignmentContent');
const backToAssignmentFiles = document.querySelector('#backToAssignmentFiles');

function assignmentDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('amirali-admin-assignments', 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('files')) request.result.createObjectStore('files');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seedPreviewAssignments() {
  try {
    const response = await fetch('/api/admin/preview-assignments');
    if (!response.ok) return;
    const { assignments } = await response.json();
    const database = await assignmentDatabase();
    for (const [assignmentId, entries] of Object.entries(assignments)) {
      const existing = await new Promise((resolve, reject) => {
        const transaction = database.transaction('files', 'readonly');
        const request = transaction.objectStore('files').get(assignmentId);
        transaction.oncomplete = () => resolve(request.result || []);
        transaction.onerror = () => reject(transaction.error);
      });
      const additions = entries.filter(entry => !existing.some(file => file.name === entry.name)).map(entry => {
        const bytes = Uint8Array.from(atob(entry.data), character => character.charCodeAt(0));
        return new File([bytes], entry.name, { type: entry.type, lastModified: Date.now() });
      });
      if (additions.length) await new Promise((resolve, reject) => {
        const transaction = database.transaction('files', 'readwrite');
        transaction.objectStore('files').put([...existing, ...additions], assignmentId);
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
      });
    }
    database.close();
  } catch {}
}

const previewAssignmentsReady = seedPreviewAssignments();

async function getFiles(assignmentId) {
  const database = await assignmentDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('files', 'readonly');
    const request = transaction.objectStore('files').get(assignmentId);
    transaction.oncomplete = () => { database.close(); resolve(request.result || []); };
    transaction.onerror = () => { database.close(); reject(transaction.error); };
  });
}

async function setBoatStatus(assignmentId) {
  const status = document.querySelector(`[data-assignment-status="${assignmentId}"]`);
  const files = await getFiles(assignmentId);
  status.textContent = files.length ? `${files.length} فایل آماده` : 'هنوز فایلی اضافه نشده';
}

async function showFile(assignmentId, index) {
  const files = await getFiles(assignmentId);
  const file = files[index];
  if (!file) return;
  if (file.name.toLowerCase().endsWith('.txt')) {
    assignmentContent.textContent = await file.text();
    assignmentContent.hidden = false;
    assignmentFileList.hidden = true;
    backToAssignmentFiles.hidden = false;
    return;
  }
  const url = URL.createObjectURL(file);
  const download = document.createElement('a');
  download.href = url;
  download.download = file.name;
  document.body.append(download);
  download.click();
  download.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function openAssignment(assignmentId) {
  const files = await getFiles(assignmentId);
  document.querySelector('#assignmentDialogTitle').textContent = assignmentLabels[assignmentId];
  assignmentFileList.replaceChildren();
  assignmentContent.hidden = true;
  assignmentFileList.hidden = false;
  backToAssignmentFiles.hidden = true;
  if (!files.length) {
    const empty = document.createElement('div');
    empty.className = 'assignment-empty';
    empty.textContent = 'فایلی برای این تکلیف پیدا نشد.';
    assignmentFileList.append(empty);
  }
  files.forEach((file, index) => {
    const row = document.createElement('div');
    row.className = 'assignment-file-entry';
    const name = document.createElement('strong');
    name.textContent = file.name;
    const button = document.createElement('button');
    button.className = 'btn o';
    button.type = 'button';
    button.textContent = file.name.toLowerCase().endsWith('.txt') ? 'باز کردن تکلیف' : 'دریافت پاورپوینت';
    button.addEventListener('click', () => showFile(assignmentId, index));
    row.append(name, button);
    assignmentFileList.append(row);
  });
  assignmentDialog.showModal();
  if (files[0]?.name.toLowerCase().endsWith('.txt')) await showFile(assignmentId, 0);
}

assignmentSea.addEventListener('click', async event => {
  const boat = event.target.closest('[data-assignment]');
  if (!boat) return;
  await previewAssignmentsReady;
  const seaBounds = assignmentSea.getBoundingClientRect();
  const swimmerBounds = assignmentSwimmer.getBoundingClientRect();
  const boatBounds = boat.getBoundingClientRect();
  assignmentSwimmer.style.transform = `translate(${boatBounds.left + boatBounds.width / 2 - swimmerBounds.left}px, ${boatBounds.top + boatBounds.height / 2 - swimmerBounds.top}px)`;
  assignmentSea.querySelectorAll('.assignment-boat').forEach(item => item.classList.remove('arrived'));
  boat.classList.add('arrived');
  await new Promise(resolve => setTimeout(resolve, 800));
  await openAssignment(boat.dataset.assignment);
  if (boat.dataset.assignment === 'business-model' && location.hostname === '127.0.0.1') {
    fetch('/api/admin/open-presentation', { method: 'POST' }).catch(() => {});
  }
});

document.querySelector('#closeAssignment').addEventListener('click', () => assignmentDialog.close());
backToAssignmentFiles.addEventListener('click', () => {
  assignmentContent.hidden = true;
  assignmentFileList.hidden = false;
  backToAssignmentFiles.hidden = true;
});
Object.keys(assignmentLabels).forEach(setBoatStatus);
