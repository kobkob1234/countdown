import { auth, db, get, ref } from './firebase-config.js?v=71';
import { apiUrl } from './runtime-config.js?v=71';

const text = (id, value, tone = '') => {
  const element = document.getElementById(id);
  if (!element) return;
  element.textContent = value;
  element.dataset.tone = tone;
};

function formatTime(value) {
  const timestamp = Number(value);
  if (!timestamp) return 'לא זמין';
  return new Date(timestamp).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
}

async function loadDeviceState(username) {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window;
  const registration = supported ? await navigator.serviceWorker.getRegistration() : null;
  const subscription = registration ? await registration.pushManager.getSubscription() : null;
  const permission = 'Notification' in window ? Notification.permission : 'לא נתמך';
  const permissionLabel = { granted: 'מותרת', denied: 'חסומה', default: 'טרם נבחרה' }[permission] || permission;
  text('healthPermission', permissionLabel, permission === 'granted' ? 'good' : 'warn');
  text('healthInstalled', matchMedia('(display-mode: standalone)').matches ? 'מותקנת' : 'פתוחה בדפדפן', matchMedia('(display-mode: standalone)').matches ? 'good' : 'warn');
  text('healthSubscription', subscription ? 'פעילה' : 'לא פעילה', subscription ? 'good' : 'bad');

  let lastCheckIn = null;
  if (username && subscription) {
    const snapshot = await get(ref(db, `users/${username}/pushSubscriptions`));
    for (const entry of Object.values(snapshot.val() || {})) {
      if (entry?.sub?.endpoint === subscription.endpoint) {
        lastCheckIn = entry.lastCheckInAt || entry.updatedAt || entry.createdAt;
        break;
      }
    }
  }
  text('healthCheckIn', formatTime(lastCheckIn), lastCheckIn ? 'good' : 'warn');
  return Boolean(subscription);
}

async function loadSchedulerState() {
  try {
    const response = await fetch(apiUrl('/api/health'), { cache: 'no-store' });
    const result = await response.json();
    text('healthScheduler', result.schedulerFresh ? 'פעיל וטרי' : 'דורש בדיקה', result.schedulerFresh ? 'good' : 'bad');
    text('healthSchedulerRun', result.lastRunAt ? new Date(result.lastRunAt).toLocaleString('he-IL') : 'לא זמין', result.schedulerFresh ? 'good' : 'warn');
    const readBytes = Number(result.lastResult?.dataReadBytes) || 0;
    const readBudget = Number(result.lastResult?.dataReadBudgetBytes) || 128 * 1024;
    const readPercent = Math.round((readBytes / readBudget) * 100);
    text(
      'healthDataBudget',
      `${Math.ceil(readBytes / 1024)}KB מתוך ${Math.ceil(readBudget / 1024)}KB (${readPercent}%)`,
      readPercent <= 80 ? 'good' : readPercent <= 100 ? 'warn' : 'bad'
    );
    const memoryProjected = Number(result.freeTierGuard?.projectedMaxSchedulerMemoryGbHours) || 180;
    const memoryAllowance = Number(result.freeTierGuard?.vercelHobbyMemoryGbHours) || 360;
    text('healthVercelBudget', `${memoryProjected} מתוך ${memoryAllowance} GB‑שעה (תקרה מתוכננת)`, 'good');
  } catch {
    text('healthScheduler', 'לא ניתן לבדוק', 'bad');
    text('healthSchedulerRun', 'לא זמין', 'warn');
    text('healthDataBudget', 'לא זמין', 'warn');
    text('healthVercelBudget', 'לא זמין', 'warn');
  }
}

export function initNotificationHealth(username) {
  const dialog = document.getElementById('notificationHealthDialog');
  const openButton = document.getElementById('notificationHealthBtn');
  const closeButton = document.getElementById('closeNotificationHealthBtn');
  const refreshButton = document.getElementById('refreshNotificationHealthBtn');
  const testButton = document.getElementById('roundTripPushTestBtn');
  if (!dialog || !openButton) return;

  const refresh = async () => {
    text('healthScheduler', 'בודק…');
    const [subscribed] = await Promise.all([
      loadDeviceState(username).catch(() => false),
      loadSchedulerState()
    ]);
    if (testButton) testButton.disabled = !subscribed;
  };

  openButton.addEventListener('click', async () => {
    dialog.showModal();
    await refresh();
  });
  closeButton?.addEventListener('click', () => dialog.close());
  refreshButton?.addEventListener('click', refresh);
  testButton?.addEventListener('click', async () => {
    testButton.disabled = true;
    text('healthTestResult', 'שולח בדיקה…');
    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) throw new Error('יש להתחבר מחדש לפני הבדיקה');
      const response = await fetch(apiUrl('/api/push/test'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` }
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'הבדיקה נכשלה');
      text('healthTestResult', `נשלח למכשירים: ${result.sent}. מזהה: ${result.deliveryId}`, 'good');
    } catch (error) {
      text('healthTestResult', error.message || 'הבדיקה נכשלה', 'bad');
    } finally {
      testButton.disabled = false;
    }
  });
}
