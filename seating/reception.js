// The reception and usher views share the coordinator's two existing event lists.
const el = id => document.getElementById(id);
const clean = value => String(value ?? '').trim();
const cakeOf = g => clean(g?.giftGroup);
const partyOf = g => clean(g?.party);
const isGroup = value => value !== '' && value !== '0';
const eventLabel = () => currentEventId === 'tainan' ? '台南場' : '南投場';
const isReception = () => ['desk', 'usher', 'manage'].includes(currentViewMode);
const eventGuests = (rows = globalDatabase, event = currentEventId) =>
    rows.filter(g => g.eventId === event && !g.id.startsWith('G_EMPTY_'));
const nameOf = g => clean(g.guestName) || '未命名';
const tableOf = g => clean(g.tableNo) ? `${g.tableNo} 桌` : '待排桌';
const tableNameOf = g => clean(g.tableName).replace(/\s/g, '') === `第${g.tableNo}桌` ? '' : clean(g.tableName);
const guestDetails = g => JSON.stringify([g.id, g.eventId, nameOf(g), g.relation, g.tableNo,
    g.tableName, g.diet, g.isChild, g.note, cakeOf(g), partyOf(g)]);
const giftKey = g => isGroup(cakeOf(g)) ? 'group/' + cakeOf(g) : 'guest/' + g.id;
const giftMembers = (g, rows) => rows.filter(p => p.eventId === g.eventId && giftKey(p) === giftKey(g));
const hasClaim = (g, rows) => giftMembers(g, rows).some(p => p.isGiftClaimed === 1);
const dialog = el('action');
const staffParam = new URLSearchParams(location.search).get('staff');
const staffView = ['desk', 'usher'].includes(staffParam) ? staffParam : '';
let nameLabels = new Map();
let activeFilter = 'all';
let noticeTimer;

function escapeText(value) {
    const span = document.createElement('span');
    span.textContent = value ?? '';
    return span.innerHTML;
}

function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
}

function button(text, cls, handler) {
    const b = node('button', cls, text);
    b.type = 'button';
    b.onclick = handler;
    return b;
}

function giftTotals(guests) {
    const groups = new Set(), claimed = new Set(), arrived = new Set();
    for (const g of guests) {
        if (cakeOf(g) === '0') continue;
        const key = giftKey(g);
        groups.add(key);
        if (g.isGiftClaimed) claimed.add(key);
        if (g.isCheckedIn) arrived.add(key);
    }
    const waiting = new Set([...arrived].filter(key => !claimed.has(key)));
    return { total: groups.size, claimed: claimed.size, taken: claimed, waiting };
}

function setupReception() {
    const query = new URLSearchParams(location.search);
    const view = staffView || query.get('mode');
    if (staffView) {
        document.querySelector('.roles').hidden = true;
        document.body.classList.add('staff');
    }
    el('lookup').oninput = () => renderReception(true);
    el('lookup').onkeydown = e => {
        if (e.key === 'Enter' && !e.isComposing) e.target.blur();
    };
    el('clear-search').onclick = () => {
        el('lookup').value = '';
        renderReception(true);
        el('lookup').focus();
    };
    el('dismiss').onclick = () => dialog.close();
    dialog.oncancel = e => { if (isCloudBusy) e.preventDefault(); };
    switchPage(query.get('loc') === 'nantou' ? 'nantou' : 'tainan',
        ['desk', 'usher', 'manage', 'table', 'canvas'].includes(view) ? view : 'desk');
}

function switchPage(eventId, mode) {
    if (staffView && (mode !== staffView || eventId !== (new URLSearchParams(location.search).get('loc') === 'nantou' ? 'nantou' : 'tainan'))) return;
    const changedEvent = currentEventId !== eventId;
    currentEventId = eventId;
    currentViewMode = mode;
    const admin = !['desk', 'usher'].includes(mode);
    const url = new URL(location.href);
    url.searchParams.set('loc', eventId);
    if (staffView) url.searchParams.delete('mode');
    else url.searchParams.set('mode', mode);
    history.replaceState(null, '', url);
    el('event-select').value = eventId;
    el('manage-nav').hidden = !admin;
    for (const b of document.querySelectorAll('[data-view]')) {
        const active = admin && b.closest('.roles') ? 'manage' : mode;
        b.setAttribute('aria-pressed', b.dataset.view === active);
    }
    el('guest-panel').style.display = 'none';
    el('receipt').hidden = true;
    el('reception').hidden = !isReception();
    document.querySelector('.workspace').hidden = isReception();
    for (const view of ['table', 'canvas']) el('view-' + view).style.display = mode === view ? 'flex' : 'none';
    el('canvas-title').textContent = eventLabel() + '場地';
    el('table-title').textContent = eventLabel() + '名單';
    el('work-title').textContent = ({desk: '賓客簽到', usher: '帶位查詢', manage: '現場總覽'})[mode] || '';
    el('lookup').placeholder = mode === 'usher' ? '搜尋姓名、關係、桌號或桌名' : '搜尋姓名、關係、桌號或群組';
    if (changedEvent) {
        el('lookup').value = '';
        el('search-guest-input').value = '';
    }
    activeFilter = 'all';
    el('matches').scrollTop = 0;
    applyToolbarState();
    renderAll(false);
    refreshConnectionUI();
}

function refreshConnectionUI() {
    const note = el('sync-note');
    note.hidden = isCloudInitialized && isCloudConnected;
    note.textContent = syncIssue ? '無法同步名單，請檢查連線並重新整理。'
        : !isCloudInitialized ? '正在讀取名單，連線後即可操作。'
        : '連線中斷，僅供查詢。請等同步完成後再簽到或發餅。';
    el('event-select').disabled = !!staffView || isCloudBusy;
    el('dismiss').disabled = isCloudBusy;
    for (const b of document.querySelectorAll('[data-view]')) b.disabled = isCloudBusy;
    for (const b of document.querySelectorAll('#guest-results .write')) b.disabled = !canWrite();
    if (dialog.open && isCloudBusy) {
        info(isCloudConnected ? '正在儲存，請稍候…' : '等候重新連線，尚未確認。請勿重複操作或發餅。');
    }
}

function matchesGuest(g, query) {
    const fields = [nameOf(g), g.relation, g.tableNo, g.tableName, tableOf(g), partyOf(g)];
    if (currentViewMode !== 'usher') fields.push(cakeOf(g));
    const key = clean(query).toLowerCase().replace(/\s/g, '');
    if (/^(第)?\d+(桌)?$/.test(key)) {
        const n = key.replace(/第|桌/g, '');
        if (String(g.tableNo) === n) return true;
        if (key !== n) return false;
        return partyOf(g) === n || (currentViewMode !== 'usher' && cakeOf(g) === n);
    }
    return !key || fields.some(v => clean(v).toLowerCase().replace(/\s/g, '').includes(key));
}

function person(g, detail = '') {
    const block = node('div', 'person');
    const line = node('div', 'person-name', nameOf(g));
    if (nameLabels.has(g.id)) line.append(node('small', 'tag', nameLabels.get(g.id)));
    if (g.isChild) line.append(node('small', 'tag', '兒童'));
    if (g.diet && g.diet !== '葷') line.append(node('small', 'tag', g.diet));
    block.append(line, node('div', 'detail', [g.relation, detail].filter(Boolean).join(' · ')));
    return block;
}

function renderReception(reset = false) {
    const usher = currentViewMode === 'usher';
    const guests = eventGuests();
    const gifts = giftTotals(guests);
    const arrived = guests.filter(g => g.isCheckedIn).length;
    const pendingParties = new Map();
    const byName = new Map();
    for (const g of guests) {
        const key = partyKey(g);
        if (key && !g.isCheckedIn) pendingParties.set(key, (pendingParties.get(key) || 0) + 1);
        const name = nameOf(g);
        if (!byName.has(name)) byName.set(name, []);
        byName.get(name).push(g.id);
    }
    nameLabels = new Map();
    for (const ids of byName.values()) {
        if (ids.length > 1) ids.forEach((id, i) => nameLabels.set(id, `同名 ${i+1}/${ids.length}`));
    }
    const query = el('lookup').value;
    const totals = el('totals');
    totals.replaceChildren(node('span', '', `已到 ${arrived} / ${guests.length} 人`));
    if (!usher) totals.append(node('span', '', `已領餅 ${gifts.claimed} / ${gifts.total} 組`));
    const filters = [
        ['all', '全部', () => true],
        ['absent', '未到', g => !g.isCheckedIn],
        ['here', '已到', g => g.isCheckedIn],
        ...usher ? [] : [
            ['gift', '待領餅', g => g.isCheckedIn && gifts.waiting.has(giftKey(g))],
            ['claimed', '已領餅', g => gifts.taken.has(giftKey(g))]
        ],
        ['unassigned', '待排桌', g => !g.tableNo]
    ];
    el('filters').replaceChildren();
    for (const [key, label, test] of filters) {
        const count = key === 'gift' ? gifts.waiting.size + ' 組'
            : key === 'claimed' ? gifts.claimed + ' 組' : guests.filter(test).length;
        const b = button(label, '', () => { activeFilter = key; renderReception(true); });
        b.append(node('span', '', count));
        b.setAttribute('aria-pressed', key === activeFilter);
        el('filters').append(b);
    }
    el('clear-search').hidden = !query;
    const test = filters.find(f => f[0] === activeFilter)[2];
    const results = guests.filter(g => test(g) && matchesGuest(g, query));
    const note = el('result-note');
    note.textContent = activeFilter === 'gift' ? '只列出已到且尚未領餅的賓客，同組僅發一份。'
        : activeFilter === 'claimed' ? '同組共領一份。若誤登，可從任一組員撤銷整組領餅。'
        : query ? `找到 ${results.length} 位賓客` : '';
    const fragment = document.createDocumentFragment();
    for (const g of results) {
        const row = node('article', 'result');
        const seat = node('div', 'seat' + (g.tableNo ? '' : ' pending'), tableOf(g));
        const claimed = gifts.taken.has(giftKey(g));
        const detail = [tableNameOf(g), !usher && (cakeOf(g) === '0' ? '免領餅' : claimed ? '已領餅' :
            g.isCheckedIn ? '待領餅' : '')].filter(Boolean).join(' · ');
        const who = person(g, detail);
        if (currentViewMode === 'manage' && g.note) who.append(node('div', 'detail', g.note));
        const actions = node('div', 'row-actions');
        row.append(seat, who, actions);
        if (!usher && claimed && cakeOf(g) !== '0') {
            actions.append(button('撤銷領餅', 'write undo-gift', () => undoGift(g)));
        }
        if (usher) {
            who.append(node('small', g.isCheckedIn ? 'arrived' : 'detail', g.isCheckedIn ? '已簽到' : '未簽到'));
            if (g.tableNo) actions.append(button('看位置', 'primary', () => showTable(g)));
            else actions.append(node('span', 'attention', '請洽總召'));
        } else if (currentViewMode === 'manage') {
            actions.append(node('span', g.isCheckedIn ? 'arrived' : 'detail', g.isCheckedIn ? '已簽到' : '未簽到'),
                button('編輯', 'soft', () => openGuestModal(g.id)));
        } else if (!g.isCheckedIn) {
            actions.append(button('簽到', 'write primary', () => checkIn(g)));
        } else {
            const remaining = pendingParties.get(partyKey(g));
            if (remaining) {
                who.append(button(`同行還有 ${remaining} 人未到 ›`, 'write follow-up', () => checkIn(g)));
            }
            if (cakeOf(g) !== '0' && !claimed) {
                actions.append(button('領餅', 'write gift', () => giftDialog([g], false)));
            }
            const undo = button('已簽到', 'write arrived', () => undoArrival(g));
            undo.setAttribute('aria-label', `${nameOf(g)} 已簽到，撤銷本人簽到`);
            undo.title = '撤銷本人簽到';
            undo.append(node('span', 'undo-arrow', ' ↶'));
            actions.append(undo);
        }
        fragment.append(row);
    }
    if (!results.length) {
        const empty = node('div', 'empty', !isCloudInitialized && !guests.length ? '等待同步名單…'
            : !guests.length ? `${eventLabel()}尚無賓客名單` : '沒有符合條件的賓客');
        if (query || activeFilter !== 'all') empty.append(button('顯示全部賓客', 'soft', () => {
            activeFilter = 'all'; el('lookup').value = ''; renderReception(true);
        }));
        fragment.append(empty);
    }
    el('guest-results').replaceChildren(fragment);
    if (reset) el('matches').scrollTop = 0;
    if (usher && dialog.open && dialog.dataset.guest) {
        const live = guests.find(p => p.id === dialog.dataset.guest);
        if (live?.tableNo) showTable(live);
        else finish('座位已變更，請重新查詢或洽總召。');
    }
    refreshConnectionUI();
}

function info(message = '') {
    el('action-info').textContent = message;
    el('action-info').hidden = !message;
}

function modal(title, buttons) {
    delete dialog.dataset.guest;
    el('receipt').hidden = true;
    el('action-title').textContent = title;
    const body = el('action-body');
    body.replaceChildren();
    body.scrollTop = 0;
    el('action-buttons').replaceChildren(...buttons);
    info();
    if (!dialog.open) dialog.showModal();
    el('dismiss').focus({preventScroll: true});
    return body;
}

const closeButton = (label = '取消') => button(label, 'soft', () => dialog.close());

function finish(message) {
    dialog.close();
    clearTimeout(noticeTimer);
    el('receipt').textContent = message;
    el('receipt').hidden = false;
    noticeTimer = setTimeout(() => { el('receipt').hidden = true; }, 5500);
    if (currentViewMode === 'desk') {
        el('lookup').value = '';
        renderReception(true);
        if (matchMedia('(pointer:fine)').matches) el('lookup').focus();
    }
}

// Resolve by ID on every Firebase retry. Never toggle against a stale list index.
function verifyGuest(rows, expected) {
    const live = rows.find(g => g.id === expected.id);
    if (!live || guestDetails(live) !== guestDetails(expected)) {
        throw new Error('賓客資料或桌次已變更，請關閉視窗後重新查詢。');
    }
    return live;
}

async function commitAction(update, success) {
    if (isCloudBusy) return;
    const body = el('action-body'), footer = el('action-buttons');
    body.inert = footer.inert = true;
    try {
        await transactGuests(update);
    } catch (error) {
        info(error.message);
        return;
    } finally {
        body.inert = footer.inert = false;
    }
    info();
    success();
}

// Explicit party codes take priority. "0" opts out, blanks use the old cake code.
// A matching name alone never authorizes checking someone in.
function partyKey(g) {
    const code = partyOf(g);
    if (code) return code === '0' ? '' : 'party/' + code;
    return isGroup(cakeOf(g)) ? 'gift/' + cakeOf(g) : '';
}

function checkIn(target) {
    const guests = eventGuests();
    const key = partyKey(target);
    const linked = guests.filter(g => g.id !== target.id && key && partyKey(g) === key);
    const sameName = g => nameOf(g) !== '未命名' && nameOf(g) === nameOf(target);
    const maybe = guests.filter(g => g.id !== target.id && !linked.includes(g)
        && (sameName(g) || (isGroup(cakeOf(target)) && cakeOf(target) === cakeOf(g))));
    const listed = [target, ...linked, ...maybe];
    const selected = new Map();
    if (!target.isCheckedIn) selected.set(target.id, target);
    const submit = button('', 'primary', () => {
        const chosen = [...selected.values()];
        if (!chosen.length) return;
        commitAction(rows => {
            for (const g of chosen) {
                const now = verifyGuest(rows, g);
                if (now.isCheckedIn) throw new Error(`${nameOf(g)} 已在其他裝置簽到，請重新確認同行名單。`);
                now.isCheckedIn = 1;
            }
            return rows;
        }, () => giftDialog(chosen, true));
    });
    const body = modal(`確認簽到 · ${eventLabel()}`, [closeButton(), submit]);
    const intro = node('div', 'party-intro');
    intro.append(node('strong', '', `${nameOf(target)} · 同行 ${linked.length} 人`));
    const self = button('只簽本人', 'text-btn', () => {
        selected.clear();
        selected.set(target.id, target);
        paint();
    });
    if (linked.length || maybe.length) {
        if (!target.isCheckedIn) intro.append(self);
        if (linked.some(g => !g.isCheckedIn)) {
            intro.append(button('同行全到', 'text-btn', () => {
                for (const g of [target, ...linked]) if (!g.isCheckedIn) selected.set(g.id, g);
                paint();
            }));
        }
    }
    body.append(intro, node('p', 'hint', '請只勾選已到場的賓客，稍後可再補簽。'));
    const choices = node('div', 'choices');
    const extra = node('details', 'extra');
    const search = node('input');
    search.type = 'search';
    search.placeholder = '輸入其他同行者姓名或桌號';
    search.setAttribute('aria-label', search.placeholder);
    const matches = node('div', 'choices');
    extra.append(node('summary', '', '加選其他同行賓客'), search, matches);
    body.append(choices, extra);

    // With a legacy cake code, require confirmation across tables or for unusually large groups.
    for (const g of linked) {
        if (!g.isCheckedIn && !target.isCheckedIn && (isGroup(partyOf(target)) ||
            (target.tableNo && g.tableNo === target.tableNo && linked.length < 12))) selected.set(g.id, g);
    }

    function choice(g, label, extraResult = false) {
        const row = node('label', 'choice' + (g.isCheckedIn ? ' done' : ''));
        const box = node('input');
        box.type = 'checkbox';
        box.checked = !!g.isCheckedIn || selected.has(g.id);
        box.disabled = !!g.isCheckedIn;
        const who = person(g, label);
        if (g.isCheckedIn) who.append(node('small', 'arrived', '已簽到，不重複計入'));
        row.append(box, who, node('strong', g.tableNo ? '' : 'attention', tableOf(g)));
        box.onchange = () => {
            if (box.checked) selected.set(g.id, g);
            else selected.delete(g.id);
            if (extraResult) { search.value = ''; extra.open = false; }
            paint();
        };
        return row;
    }

    function searchExtra() {
        matches.replaceChildren();
        if (!clean(search.value)) return;
        const found = guests.filter(g => !listed.includes(g) && !selected.has(g.id) && matchesGuest(g, search.value));
        for (const g of found) matches.append(choice(g, '加選同行', true));
        if (!found.length) matches.append(node('p', 'hint', '查無其他符合的賓客'));
    }

    function paint() {
        choices.replaceChildren(choice(target, '本人'));
        for (const g of linked) {
            const label = isGroup(partyOf(target)) ? '同行' : '同領餅群組';
            choices.append(choice(g, label));
        }
        for (const g of selected.values()) if (!listed.includes(g)) choices.append(choice(g, '加選同行'));
        if (maybe.length) {
            choices.append(node('p', 'attention', '以下賓客未列入同行，請核對後再勾選。'));
            for (const g of maybe) choices.append(choice(g, sameName(g) ? '同名，請核對' : '同行群組不同'));
        }
        searchExtra();
        submit.textContent = `確認簽到 ${selected.size} 人`;
        submit.disabled = !selected.size;
    }
    search.oninput = searchExtra;
    paint();
}

function undoArrival(g) {
    const undo = button('撤銷本人簽到', 'danger', () => commitAction(rows => {
        const person = verifyGuest(rows, g);
        if (!person.isCheckedIn) throw new Error('此人已撤銷簽到，請重新查詢。');
        person.isCheckedIn = 0;
        return rows;
    }, () => finish(`已撤銷 ${nameOf(g)} 的簽到，領餅紀錄不變。`)));
    const body = modal('撤銷簽到？', [closeButton('返回'), undo]);
    body.append(person(g, tableOf(g)), node('p', 'hint', '只撤銷這位賓客的簽到。同行者與領餅紀錄均會保留。'));
}

function changeGift(rows, expected, group, claim, requireArrival) {
    const live = verifyGuest(rows, expected);
    const members = giftMembers(live, eventGuests(rows, live.eventId));
    const expectedById = new Map(group.map(p => [p.id, p]));
    if (cakeOf(live) === '0' || members.length !== group.length ||
        members.some(p => !expectedById.has(p.id))) {
        throw new Error('領餅群組已變更，請關閉後重新核對。');
    }
    if (requireArrival && !live.isCheckedIn) throw new Error('簽到已撤銷，請先核對到場人員。');
    if (members.some(g => g.isGiftClaimed) === claim) {
        throw new Error(claim ? '此組已領餅，請勿重複發放。' : '此組已撤銷領餅，請勿重複操作。');
    }
    // Another desk may have undone and reissued a gift while this dialog was open.
    for (const p of members) {
        const before = expectedById.get(p.id);
        if (before.giftRevision !== p.giftRevision || before.isGiftClaimed !== p.isGiftClaimed ||
            nameOf(before) !== nameOf(p)) {
            throw new Error('領餅紀錄或姓名已更新，請關閉後重新核對。');
        }
        p.isGiftClaimed = claim ? 1 : 0;
        p.giftRevision = (Number(p.giftRevision) || 0) + 1;
    }
    return rows;
}

function giftDialog(chosen, afterArrival) {
    const all = eventGuests();
    const summary = chosen.map(g => `${nameOf(g)}（${tableOf(g)}）`).join('、');
    const groups = new Map();
    for (const g of chosen) if (cakeOf(g) !== '0' && !groups.has(giftKey(g))) groups.set(giftKey(g), g);
    const open = [...groups.values()].filter(g => !hasClaim(g, all));
    const previously = groups.size - open.length;
    const completed = `已簽到 ${chosen.length} 人 · ${summary}` + (previously ? ' · 已領餅，請勿重複發放' : '');
    if (!open.length) return finish(afterArrival ? completed : '此組已領餅或免領餅，無需再發放。');
    const title = afterArrival ? `已簽到 ${chosen.length} 人` : '確認領餅';
    const later = button('稍後再領', 'soft', () => finish(afterArrival ? completed : '未變更領餅紀錄'));
    const body = modal(title, [later]);
    body.append(node('p', 'seat-summary', summary));
    if (chosen.some(g => !g.tableNo)) body.append(node('p', 'attention', '尚有賓客待排桌，請洽總召。'));
    if (previously) body.append(node('p', 'hint', `其中 ${previously} 組已領餅，請勿重複發放。`));
    body.append(node('p', 'hint', '請在畫面顯示「領餅成功」後再發放，每組一份。'));
    let remaining = open.length;
    for (const g of open) {
        const members = giftMembers(g, all);
        const row = node('div', 'gift-row');
        const label = isGroup(cakeOf(g)) ? `群組 ${cakeOf(g)}` : '個別領餅';
        const names = chosen.filter(p => giftKey(p) === giftKey(g)).map(nameOf).join('、');
        const detail = node('div');
        detail.append(node('strong', '', names), node('div', 'detail', label));
        const claim = button('確認領餅', 'gift', () => commitAction(
            rows => changeGift(rows, g, members, true, afterArrival || currentViewMode === 'desk'),
            () => {
                remaining--;
                claim.textContent = '領餅成功';
                claim.disabled = true;
                if (!remaining) finish(`領餅成功 · ${names}（${label}）${afterArrival ? '｜' + summary : ''}`);
            }));
        row.append(detail, claim);
        body.append(row);
    }
}

function undoGift(g) {
    if (currentViewMode === 'usher' || cakeOf(g) === '0') return;
    const group = giftMembers(g, eventGuests());
    const label = isGroup(cakeOf(g)) ? `領餅群組 ${cakeOf(g)}` : '個別領餅';
    const undo = button('確認撤銷領餅', 'danger', () => commitAction(
        rows => changeGift(rows, g, group, false, false),
        () => finish(`${label}（${nameOf(g)}）已撤銷領餅。簽到紀錄保留。`)));
    const body = modal('撤銷領餅？', [closeButton('返回'), undo]);
    body.append(node('p', 'seat-summary', `${eventLabel()} · ${label}`),
        node('p', 'attention', '請確認喜餅尚未發出或已收回。'),
        node('p', 'hint', (group.length > 1 ? '撤銷後整組可重新領取一份。' : '撤銷後可重新領取一份。') + '簽到紀錄不變。'),
        node('p', '', group.map(p => `${nameOf(p)}（${tableOf(p)}）`).join('、')));
}

function showTable(g) {
    const members = eventGuests().filter(p => p.tableNo === g.tableNo);
    const body = modal(`${tableOf(g)} · ${nameOf(g)}`, [closeButton('返回查詢')]);
    dialog.dataset.guest = g.id;
    const venue = currentEventId === 'tainan' ? '台南晶英酒店' : '南投涵碧樓';
    body.append(node('p', 'seat-summary', [venue, tableNameOf(g)].filter(Boolean).join(' · ')));
    const tables = new Set(globalDatabase.filter(p => p.eventId === currentEventId && p.tableNo).map(p => p.tableNo));
    const pos = no => globalTablePositions[currentEventId + '_' + no];
    if (pos(g.tableNo)) {
        const placed = [...tables].filter(no => pos(no));
        const xs = placed.map(no => pos(no).x), ys = placed.map(no => pos(no).y);
        const minX = Math.min(...xs), minY = Math.min(...ys);
        const width = Math.max(...xs) - minX + 350, height = Math.max(...ys) - minY + 350;
        const map = node('div', 'floor-plan');
        const sheet = node('div', 'floor-sheet');
        sheet.style.aspectRatio = `${width} / ${height}`;
        sheet.style.minWidth = Math.ceil(width / 350) * 50 + 'px';
        for (const no of placed) {
            const table = node('span', no === g.tableNo ? 'selected' : '', no);
            table.style.left = ((pos(no).x - minX + 175) / width * 100) + '%';
            table.style.top = ((pos(no).y - minY + 175) / height * 100) + '%';
            sheet.append(table);
        }
        map.append(sheet);
        body.append(map);
        sheet.querySelector('.selected').scrollIntoView({block: 'nearest', inline: 'center'});
    } else body.append(node('p', 'attention', '此桌尚未標示位置，請向總召確認。'));
    body.append(node('h3', '', `同桌名單 · 已到 ${members.filter(p => p.isCheckedIn).length} / ${members.length} 人`));
    for (const p of members) {
        const row = node('div', 'table-member');
        row.append(person(p, ''), node('span', p.isCheckedIn ? 'arrived' : 'detail', p.isCheckedIn ? '已簽到' : '未簽到'));
        body.append(row);
    }
}

// These links simplify the visible controls. They are not an authorization boundary.
function shareLinks() {
    const body = modal(eventLabel() + '工作連結', [closeButton('完成')]);
    body.append(node('p', 'hint', '各連結只顯示本場指定的工作畫面。系統沒有登入驗證，請只轉傳給工作人員。'));
    for (const [role, label] of [['desk', '簽到與領餅'], ['usher', '帶位查詢']]) {
        const url = new URL(location.pathname, location.origin);
        url.searchParams.set('loc', currentEventId);
        url.searchParams.set('staff', role);
        const field = node('input', 'staff-link');
        field.readOnly = true;
        field.value = url.href;
        field.setAttribute('aria-label', label + '連結');
        field.onclick = () => field.select();
        const copy = button('複製連結', 'primary', async () => {
            try {
                await navigator.clipboard.writeText(field.value);
                copy.textContent = '已複製';
            } catch {
                field.select();
                info('請長按或使用複製快捷鍵複製連結。');
            }
        });
        const row = node('div', 'gift-row');
        row.append(node('strong', '', label), copy);
        body.append(row, field);
    }
}
