import { AppState, $ } from './state.js?v=71';
import { authenticateProfile, signOutProfile } from './firebase-config.js?v=71';

let authPromise = null;

export const cleanUsername = (name) => String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');

function getProfileDialog() {
    const dialog = $('profileDialog');
    const form = $('profileForm');
    const input = $('profileUsername');
    const error = $('profileError');
    if (!dialog || !form || !input || !error) {
        throw new Error('Profile dialog is missing from the page');
    }
    return { dialog, form, input, error };
}

function requestUsername(previousUsername = '', errorMessage = '') {
    const { dialog, form, input, error } = getProfileDialog();
    input.value = previousUsername;
    error.textContent = errorMessage;
    if (!dialog.open) dialog.showModal();
    dialog.addEventListener('cancel', (event) => event.preventDefault(), { once: true });

    return new Promise((resolve) => {
        const submit = (event) => {
            event.preventDefault();
            const username = cleanUsername(input.value);
            if (!username) {
                error.textContent = 'יש להזין שם פרופיל תקין';
                input.focus();
                return;
            }
            form.removeEventListener('submit', submit);
            dialog.close();
            resolve(username);
        };
        form.addEventListener('submit', submit);
        queueMicrotask(() => input.focus());
    });
}

function updateProfileButton(currentUser) {
    const userBtn = $('userBtn');
    if (!userBtn) return;
    const label = userBtn.querySelector('span:last-child');
    if (label) label.textContent = currentUser;
    else userBtn.textContent = `👤 ${currentUser}`;
    userBtn.setAttribute('aria-label', `פרופיל נוכחי: ${currentUser}. לחיצה להחלפה`);
    userBtn.onclick = async (event) => {
        event.preventDefault();
        await logout();
    };
}

async function initializeAuth() {
    const isLocalDevelopment = ['localhost', '127.0.0.1'].includes(location.hostname);
    const developmentProfile = isLocalDevelopment
        ? cleanUsername(new URLSearchParams(location.search).get('devProfile'))
        : '';
    let username = developmentProfile || cleanUsername(localStorage.getItem('countdown_username'));

    while (true) {
        if (!username) username = await requestUsername();
        try {
            await authenticateProfile(username);
            break;
        } catch (error) {
            console.error('[auth] profile rejected:', error);
            if (developmentProfile) {
                console.warn('[auth] Using local-development profile without cloud authentication');
                break;
            }
            localStorage.removeItem('countdown_username');
            username = await requestUsername(username, 'הפרופיל לא אושר. בדקו את השם ונסו שוב.');
        }
    }

    localStorage.setItem('countdown_username', username);
    AppState.currentUser = username;
    updateProfileButton(username);
    return username;
}

export function initAuth() {
    if (!authPromise) authPromise = initializeAuth();
    return authPromise;
}

export function getCurrentUser() {
    return AppState.currentUser;
}

export async function logout() {
    localStorage.removeItem('countdown_username');
    await signOutProfile().catch(() => {});
    location.reload();
}
