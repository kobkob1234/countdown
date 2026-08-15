// ============================================
// Firebase Configuration & Initialization
// ============================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import {
    getDatabase,
    ref,
    set,
    get,
    onValue,
    push,
    remove,
    onChildAdded,
    onChildChanged,
    onChildRemoved,
    update,
    goOnline,
    goOffline
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
import {
    browserLocalPersistence,
    getAuth,
    onAuthStateChanged,
    setPersistence,
    signInWithCustomToken,
    signOut
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { apiUrl } from './runtime-config.js?v=71';

import { AppState } from './state.js?v=71';

// Firebase configuration
const firebaseConfig = {
    apiKey: "AIzaSyB_IflOD8CwVLQQjqtz_ZKWzbfgCiOm2Js",
    authDomain: "countdown-463de.firebaseapp.com",
    databaseURL: "https://countdown-463de-default-rtdb.firebaseio.com",
    projectId: "countdown-463de",
    storageBucket: "countdown-463de.firebasestorage.app",
    messagingSenderId: "1016385864732",
    appId: "1:1016385864732:web:8a82e771e1f4be567a8bd9"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
export const db = getDatabase(app);
export const auth = getAuth(app);

// Store in AppState for global access
AppState.db = db;

// Re-export Firebase functions for convenience
export {
    ref,
    set,
    get,
    onValue,
    push,
    remove,
    onChildAdded,
    onChildChanged,
    onChildRemoved,
    update,
    goOnline,
    goOffline
};

export async function authenticateProfile(username) {
    await setPersistence(auth, browserLocalPersistence);
    if (auth.currentUser?.uid === username) return auth.currentUser;

    const response = await fetch(apiUrl('/api/session'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username })
    });
    if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || 'Profile sign-in failed');
    }

    const { customToken } = await response.json();
    const credential = await signInWithCustomToken(auth, customToken);
    return credential.user;
}

export function observeAuth(callback) {
    return onAuthStateChanged(auth, callback);
}

export async function signOutProfile() {
    await signOut(auth);
}

// Helper to get database reference
export function getDbRef(path) {
    return ref(db, path);
}

// Events reference
export const eventsRef = ref(db, 'events');

// Get user-specific references
export function getUserTasksRef(username) {
    return ref(db, `users/${username}/tasks`);
}

export function getUserSubjectsRef(username) {
    return ref(db, `users/${username}/subjects`);
}

export function getUserPushSubscriptionsRef(username, key) {
    return ref(db, `users/${username}/pushSubscriptions/${key}`);
}
