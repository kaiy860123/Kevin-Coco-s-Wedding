// Firebase v8. Keep the last received snapshot separate from the mutable seating editor.
let dbRef;
let isCloudConnected = false;
let isCloudInitialized = false;
let isCloudBusy = false;
let syncIssue = '';
let lastReceived;

function canWrite() {
    return isCloudConnected && isCloudInitialized && !isCloudBusy;
}

function updateCloudStatus() {
    const status = document.getElementById('cloud-status');
    status.className = isCloudConnected && isCloudInitialized ? 'cloud-online' : 'cloud-offline';
    status.textContent = syncIssue || (isCloudBusy ? (isCloudConnected ? '儲存中…' : '等待重連')
        : !isCloudConnected ? '離線唯讀' : isCloudInitialized ? '已同步' : '同步中…');
    for (const id of ['toolbar-canvas', 'toolbar-table', 'view-canvas', 'view-table',
        'guest-panel', 'guest-modal', 'table-modal']) {
        const element = document.getElementById(id);
        if (element) element.inert = isCloudBusy;
    }
    refreshConnectionUI();
}

function readGuestRows(value) {
    const rows = Object.values(value ?? {}).filter(row => row != null);
    const ids = new Set();
    return rows.map(row => {
        if (!row.id || typeof row.id !== 'string' || ids.has(row.id)) {
            throw new Error('賓客編號缺漏或重複，請通知總召檢查名單。');
        }
        ids.add(row.id);
        return {
            ...row,
            giftGroup: String(row.giftGroup ?? '').trim(),
            isCheckedIn: Number(row.isCheckedIn) === 1 ? 1 : 0,
            isGiftClaimed: Number(row.isGiftClaimed) === 1 ? 1 : 0
        };
    });
}

function readCloudData(data) {
    return {
        guests: readGuestRows(data?.guests),
        positions: data?.positions ?? {},
        grid: data?.grid ?? { x: 3, y: 3 }
    };
}

function editorSnapshot() {
    return JSON.parse(JSON.stringify({
        guests: globalDatabase, positions: globalTablePositions, grid: globalGridParams
    }));
}

function restoreEditor() {
    const data = JSON.parse(JSON.stringify(lastReceived));
    globalDatabase = data.guests;
    globalTablePositions = data.positions;
    globalGridParams = data.grid;
    renderAll(false);
}

function receiveCloudData(data) {
    try {
        // An empty cloud record is authoritative. Never upload the browser cache on startup.
        lastReceived = readCloudData(data);
        isCloudInitialized = true;
        syncIssue = '';
    } catch {
        isCloudInitialized = false;
        syncIssue = '名單異常';
    }
    restoreEditor();
    updateCloudStatus();
}

function initCloudSync() {
    lastReceived = editorSnapshot(); // Read-only fallback until the first snapshot.
    const unavailable = () => {
        isCloudInitialized = false;
        syncIssue = '同步失敗';
        updateCloudStatus();
    };
    try {
        if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
        const db = firebase.database();
        dbRef = db.ref('weddingData');
        db.ref('.info/connected').on('value', snap => {
            isCloudConnected = snap.val() === true;
            updateCloudStatus();
        });
        dbRef.on('value', snap => receiveCloudData(snap.val()), unavailable);
    } catch {
        unavailable();
    }
}

async function runCloudTransaction(guestsOnly, transform) {
    if (isCloudBusy) throw new Error('上一筆仍在儲存，請稍候。');
    if (!canWrite()) throw new Error('尚未與雲端同步，請確認連線後重試。');
    const before = lastReceived;
    const ref = guestsOnly ? dbRef.child('guests') : dbRef;
    isCloudBusy = true;
    updateCloudStatus();
    try {
        // The SDK may retry this callback. Suppress speculative UI updates until acknowledged.
        let result, validationError;
        try {
            result = await ref.transaction(current => {
                try {
                    return transform(current);
                } catch (error) {
                    validationError = error;
                    return undefined;
                }
            }, undefined, false);
        } catch {
            throw new Error('無法確認儲存結果，請先核對最新狀態再重試。');
        }
        if (lastReceived === before) {
            const data = result.snapshot.val();
            receiveCloudData(guestsOnly ? { ...before, guests: data } : data);
        }
        if (validationError) throw validationError;
        if (!result.committed) throw new Error('資料已變更，請核對最新名單後重試。');
        return true;
    } finally {
        isCloudBusy = false;
        updateCloudStatus();
    }
}

async function transactGuests(fn) {
    return runCloudTransaction(true, current => fn(readGuestRows(current)));
}

function seatingFingerprint(data) {
    const guests = data.guests.map(({ isCheckedIn, isGiftClaimed, giftRevision, ...guest }) => guest);
    // Firebase can reorder object keys. Only the order of guests affects seating.
    return JSON.stringify({ guests, positions: data.positions, grid: data.grid }, (_, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
}

async function saveToCloud() {
    try {
        const base = lastReceived;
        const proposed = editorSnapshot();
        const fingerprint = seatingFingerprint(base);
        const edits = new Map(proposed.guests.map(g => [g.id, g]));
        if (edits.size !== proposed.guests.length) throw new Error('賓客編號重複，請重新操作。');
        return await runCloudTransaction(false, current => {
            const latest = readCloudData(current);
            if (seatingFingerprint(latest) !== fingerprint) return undefined;
            // A concurrent arrival must survive a table reorder. Reject conflicting deletions.
            const byId = new Map();
            for (const [i, guest] of latest.guests.entries()) {
                const edit = edits.get(guest.id);
                const old = base.guests[i];
                if ((!edit || edit.giftGroup !== guest.giftGroup) &&
                    (old.isCheckedIn !== guest.isCheckedIn || old.isGiftClaimed !== guest.isGiftClaimed ||
                     old.giftRevision !== guest.giftRevision)) {
                    return undefined;
                }
                byId.set(guest.id, guest);
            }
            const guests = proposed.guests.map(edit => {
                const saved = byId.get(edit.id);
                if (!saved) return edit;
                const merged = { ...edit, isCheckedIn: saved.isCheckedIn, isGiftClaimed: saved.isGiftClaimed };
                if (saved.giftRevision == null) delete merged.giftRevision;
                else merged.giftRevision = saved.giftRevision;
                return merged;
            });
            return { ...current, ...proposed, guests };
        });
    } catch (error) {
        restoreEditor();
        alert(error.message);
        return false;
    }
}
