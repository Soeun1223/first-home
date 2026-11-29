'use strict';

import { putPhoto, deletePhotos, compressImage, photoURL, forgetPhotoURL } from './photos.js?v=20261129l';
import { loadLeaflet, createMap, roundCoord, isCoord, distanceM, distanceText, searchPlace, SEOUL } from './map.js?v=20261129l';

const STORAGE_KEY = 'zipkimi:listings:v1';
// 계약 준비에 쓰려고 고른 매물 id
const CHOSEN_KEY = 'zipkimi:chosen';
const CHECKLIST_URL = 'data/checklist.json';
const FETCH_TIMEOUT_MS = 10000;
const MAX_LISTINGS = 30;
const ANSWERS = ['good', 'okay', 'bad'];
const MAX_MINUTES = 180;
// 번지(12-3), 호수(301호), 도로명 번호(이문로 107)처럼 상세 주소로 보이는 입력
const DETAIL_ADDRESS = /\d+\s*-\s*\d+|\d+\s*(번지|호)|(로|길)\s*\d+/;
// 학교·직장 같은 기준 장소(지도 거리 비교용)
const PLACES_KEY = 'zipkimi:places:v1';
const MAX_PLACES = 5;
const MAX_PHOTOS = 8;
const M2_PER_PYEONG = 3.3058;
const MAX_PYEONG = 200;

const ROOMS = { one: '원룸', onehalf: '1.5룸', two: '투룸', three: '쓰리룸 이상' };
const BTYPES = { officetel: '오피스텔', villa: '빌라', dagagu: '다가구', apt: '아파트', house: '단독주택', etc: '기타' };
const PLACE_KINDS = {
  school: { label: '학교', icon: '🎓' },
  work: { label: '직장', icon: '💼' },
  other: { label: '기타', icon: '📍' },
};

const VERDICTS = {
  pass: { label: '통과', rank: 0 },
  hold: { label: '보류', rank: 1 },
  fail: { label: '탈락', rank: 2 },
};

// 금액은 모두 만원 단위
const AMOUNT_FIELDS = {
  deposit: { label: '보증금', obj: '보증금을', top: '보증금은', ex: 500, required: true, max: 100000 },
  rent: { label: '월세', obj: '월세를', top: '월세는', ex: 45, required: true, max: 1000 },
  fee: { label: '관리비', obj: '관리비를', top: '관리비는', ex: 7, required: false, max: 200 },
};

const state = {
  checklist: null,
  listings: [],
  storageOK: true,
  sort: 'score',
  places: [],
  loaded: false, // 저장된 매물을 다 읽었는지
};

const $ = (sel) => document.querySelector(sel);

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatMan(n) {
  if (n >= 10000) {
    const eok = Math.floor(n / 10000);
    const rest = n % 10000;
    return rest ? `${eok}억 ${rest.toLocaleString('ko-KR')}만원` : `${eok}억원`;
  }
  return `${n.toLocaleString('ko-KR')}만원`;
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/* ---------- 저장소 ---------- */

function storageAvailable() {
  try {
    const k = '__zipkimi_test__';
    localStorage.setItem(k, '1');
    localStorage.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

function isValidAmount(v, max) {
  return Number.isInteger(v) && v >= 0 && v <= max;
}

// 저장된 데이터에서 읽은 매물 하나를 검사한다. 맞지 않으면 throw.
function sanitizeListing(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('매물 항목이 객체가 아님');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 30) throw new Error('매물 이름이 비었거나 너무 김');
  const out = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    name,
    answers: {},
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
  for (const [key, f] of Object.entries(AMOUNT_FIELDS)) {
    const v = raw[key] ?? 0;
    if (!isValidAmount(v, f.max)) throw new Error(`${f.label} 값이 올바르지 않음`);
    out[key] = v;
  }
  out.place = typeof raw.place === 'string' ? raw.place.trim().slice(0, 20) : '';
  for (const key of ['school', 'station']) {
    const v = raw[key];
    out[key] = Number.isInteger(v) && v >= 0 && v <= MAX_MINUTES ? v : null;
  }
  if (raw.answers && typeof raw.answers === 'object') {
    for (const [itemId, v] of Object.entries(raw.answers)) {
      if (ANSWERS.includes(v)) out.answers[itemId] = v;
    }
  }
  out.rooms = Object.hasOwn(ROOMS, raw.rooms) ? raw.rooms : '';
  out.btype = Object.hasOwn(BTYPES, raw.btype) ? raw.btype : '';
  out.area = typeof raw.area === 'number' && raw.area > 0 && raw.area <= MAX_PYEONG ? Math.round(raw.area * 10) / 10 : null;
  out.photos = Array.isArray(raw.photos)
    ? [...new Set(raw.photos.filter((x) => typeof x === 'string' && x && x.length <= 80))].slice(0, MAX_PHOTOS)
    : [];
  const pinned = isCoord(raw.lat, raw.lng);
  out.lat = pinned ? roundCoord(raw.lat) : null;
  out.lng = pinned ? roundCoord(raw.lng) : null;
  out.addr = typeof raw.addr === 'string' ? raw.addr.trim().slice(0, 60) : '';
  // 주소 검색이 건물 번호까지 맞았으면 true(도로 위치로만 찾았으면 false)
  out.precise = pinned ? raw.precise !== false : false;
  return out;
}

function hasPin(l) {
  return l.lat != null && l.lng != null;
}

/* ---------- 기준 장소(학교·직장) ---------- */

function readPlaces() {
  try {
    const data = JSON.parse(localStorage.getItem(PLACES_KEY) || '[]');
    if (!Array.isArray(data)) return [];
    return data
      .filter((p) => p && typeof p.name === 'string' && p.name.trim() && isCoord(p.lat, p.lng))
      .slice(0, MAX_PLACES)
      .map((p) => ({
        id: typeof p.id === 'string' && p.id ? p.id : newId(),
        name: p.name.trim().slice(0, 20),
        kind: Object.hasOwn(PLACE_KINDS, p.kind) ? p.kind : 'other',
        lat: roundCoord(p.lat),
        lng: roundCoord(p.lng),
      }));
  } catch {
    return [];
  }
}

function savePlaces() {
  if (!state.storageOK) return false;
  try {
    localStorage.setItem(PLACES_KEY, JSON.stringify(state.places));
    return true;
  } catch {
    showStorageWarning('저장 공간이 부족하거나 브라우저가 저장을 막아서 기준 장소를 저장하지 못했어요.');
    return false;
  }
}

function parseListings(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.listings)) {
    throw new Error('listings 목록이 없음');
  }
  if (data.listings.length > MAX_LISTINGS) throw new Error(`매물이 ${MAX_LISTINGS}개를 넘음`);
  return data.listings.map(sanitizeListing);
}

function readSaved() {
  let raw = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return { ok: true, listings: [] };
  }
  if (raw == null) return { ok: true, listings: [] };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, raw, reason: 'JSON 형식이 깨짐' };
  }
  try {
    return { ok: true, listings: parseListings(data) };
  } catch (e) {
    return { ok: false, raw, reason: e.message };
  }
}

function save() {
  if (!state.storageOK) return false;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, listings: state.listings }));
    return true;
  } catch {
    showStorageWarning('저장 공간이 부족하거나 브라우저가 저장을 막아서 방금 바꾼 내용을 저장하지 못했어요. 브라우저 설정에서 이 사이트의 저장을 허용해 주세요.');
    return false;
  }
}

function readChosen() {
  try {
    return localStorage.getItem(CHOSEN_KEY);
  } catch {
    return null;
  }
}

function writeChosen(id) {
  try {
    if (id) localStorage.setItem(CHOSEN_KEY, id);
    else localStorage.removeItem(CHOSEN_KEY);
  } catch { /* 저장이 막혀 있으면 이번 화면에서만 기억한다 */ }
}

function showStorageWarning(msg) {
  const el = $('#storage-warning');
  el.textContent = msg;
  el.hidden = false;
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/* ---------- 체크리스트 불러오기 ---------- */

function validateChecklist(data) {
  if (!data || !Array.isArray(data.tiers)) throw new Error('단계가 없음');
  if (!data.scale || !ANSWERS.every((k) => data.scale[k] && typeof data.scale[k].points === 'number')) {
    throw new Error('점수 기준이 없음');
  }
  if (!Array.isArray(data.grades) || !data.grades.some((g) => g.min === 0)) throw new Error('등급 기준이 없음');
  const ids = data.tiers.map((t) => t.id);
  if (!['essential', 'important', 'nice'].every((id) => ids.includes(id))) throw new Error('단계 구성이 맞지 않음');
  for (const t of data.tiers) {
    if (!t.name || !Array.isArray(t.items) || !t.items.length) throw new Error('단계 형식 오류');
    for (const it of t.items) {
      if (!it.id || !it.text) throw new Error('항목 형식 오류');
      if (t.points > 0 && !(it.weight > 0)) throw new Error('가중치 없음');
    }
  }
  return data;
}

async function fetchChecklist() {
  const params = new URLSearchParams(location.search);
  const demo = params.get('demo');
  // 상태 확인용: ?demo=slow 는 로딩 화면을 3초 보여 주고, ?demo=error 는 불러오기 실패를 흉내 낸다.
  if (demo === 'slow') await new Promise((r) => setTimeout(r, 3000));
  const url = demo === 'error' ? 'data/__missing__.json' : CHECKLIST_URL;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal, cache: 'no-cache' });
  } catch (e) {
    const err = new Error(e.name === 'AbortError'
      ? `서버가 ${FETCH_TIMEOUT_MS / 1000}초 안에 응답하지 않았어요.`
      : '인터넷 연결이 끊겼거나 서버에 접속할 수 없어요.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`체크리스트 파일을 찾지 못했어요(HTTP ${res.status}).`);
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('체크리스트 파일 형식이 깨져 있어요.');
  }
  try {
    return validateChecklist(data);
  } catch {
    throw new Error('체크리스트 파일의 구성이 올바르지 않아요.');
  }
}

/* ---------- 점수 계산 ---------- */
function gradeBadge(s) {
  if (s.rated) return `<span class="grade" aria-label="${s.grade}등급">${s.grade}</span>`;
  const need = Math.ceil(s.scoredTotal / 2) - s.scoredDone;
  const tip = `점수 항목을 절반 이상 확인하면 등급이 나와요(${need}개 더)`;
  return `<span class="grade grade-pending" title="${tip}" aria-label="등급 없음. ${tip}">–</span>`;
}

function allItems() {
  return state.checklist.tiers.flatMap((t) => t.items);
}

function isGate(tier) {
  return tier.points === 0;
}

// 필수 단계는 판정(통과·보류·탈락)만, 나머지 단계는 배점(80·20)에 맞춰 점수를 낸다.
// 좋음 2 · 보통 1.5 · 나쁨 0(data/checklist.json). 미확인은 점수에 넣지 않는다.
function scoreOf(listing) {
  const { scale, tiers, grades } = state.checklist;
  let answered = 0;
  let total = 0;
  let score = 0;
  const failed = [];
  const unknown = [];
  const parts = {};
  for (const tier of tiers) {
    let earned = 0;
    let max = 0;
    let done = 0;
    for (const item of tier.items) {
      total += 1;
      const v = listing.answers[item.id];
      if (isGate(tier)) {
        if (v === 'good' || v === 'bad') done += 1;
        if (v === 'bad') failed.push(item.text);
        else if (v !== 'good') unknown.push(item.text);
        continue;
      }
      // 미확인 항목은 계산에서 뺀다: 확인한 항목끼리의 비율로 단계 점수를 낸다(확인 개수는 따로 보여 줌)
      if (!v) continue;
      done += 1;
      max += item.weight * scale.good.points;
      earned += item.weight * scale[v].points;
    }
    const points = isGate(tier) || max === 0 ? 0 : Math.round((earned / max) * tier.points);
    parts[tier.id] = { points, max: tier.points, done, count: tier.items.length };
    answered += done;
    score += points;
  }
  const verdict = failed.length ? 'fail' : unknown.length ? 'hold' : 'pass';
  // 점수 항목(중요·있으면 좋음)을 절반 이상 확인해야 등급을 매긴다. 그 전에는 '–'로 두고 추천에서도 뺀다
  const scored = tiers.filter((t) => !isGate(t));
  const scoredDone = scored.reduce((n, t) => n + parts[t.id].done, 0);
  const scoredTotal = scored.reduce((n, t) => n + t.items.length, 0);
  const rated = scoredDone * 2 >= scoredTotal;
  const grade = rated ? grades.find((g) => score >= g.min).label : '–';
  return { score, grade, rated, scoredDone, scoredTotal, verdict, failed, unknown, parts, answered, total };
}

/* ---------- 입력 검사 ---------- */

function parseAmount(raw, f) {
  const s = raw.trim().replace(/[,\s]/g, '').replace(/만원?$/, '');
  if (s === '') {
    return f.required ? { error: `${f.obj} 입력하세요. 없으면 0을 입력하세요.` } : { value: 0 };
  }
  if (!/^\d+$/.test(s)) {
    return { error: `${f.top} 만원 단위 숫자만 입력하세요(예: ${f.ex}). 음수·소수점·문자는 쓸 수 없어요.` };
  }
  const n = Number(s);
  if (n > f.max) {
    return { error: `${f.top} 최대 ${formatMan(f.max)}까지 입력할 수 있어요. 원 단위로 적었다면 만원 단위로 바꿔 주세요.` };
  }
  return { value: n };
}

function validateForm(form, excludeId) {
  const errors = {};
  const values = {};
  const name = form.elements.name.value.trim();
  if (!name) {
    errors.name = '매물 이름을 입력하세요. 다른 매물과 구별할 별칭이면 돼요(예: 이문동 3층 남향).';
  } else if (name.length > 30) {
    errors.name = '매물 이름은 30자 이하로 줄여 주세요.';
  } else if (state.listings.some((l) => l.id !== excludeId && l.name === name)) {
    errors.name = '같은 이름의 매물이 이미 있어요. 층수나 방향을 붙여 다르게 지어 주세요.';
  }
  values.name = name;
  for (const [key, f] of Object.entries(AMOUNT_FIELDS)) {
    const r = parseAmount(form.elements[key].value, f);
    if (r.error) errors[key] = r.error;
    else values[key] = r.value;
  }
  values.rooms = Object.hasOwn(ROOMS, form.elements.rooms.value) ? form.elements.rooms.value : '';
  values.btype = Object.hasOwn(BTYPES, form.elements.btype.value) ? form.elements.btype.value : '';
  const area = parseArea(form.elements.area.value);
  if (area.error) errors.area = area.error;
  else values.area = area.value;
  return { values, errors };
}

// 평으로 받는다. '24㎡', '24m2'처럼 제곱미터로 적으면 평으로 바꾼다.
function parseArea(raw) {
  let s = raw.trim().replace(/[,\s]/g, '');
  if (s === '') return { value: null };
  const m2 = /(㎡|m2|m²|제곱미터)$/i.test(s);
  s = s.replace(/(㎡|m2|m²|제곱미터|평)$/i, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return { error: '면적은 숫자로 적어 주세요(예: 7.5평 또는 24㎡). 모르면 비워 두세요.' };
  let n = Number(s);
  if (m2) n /= M2_PER_PYEONG;
  n = Math.round(n * 10) / 10;
  if (n <= 0) return { error: '면적은 0보다 커야 해요.' };
  if (n > MAX_PYEONG) return { error: `면적은 ${MAX_PYEONG}평 이하로 적어 주세요. ㎡로 적었다면 끝에 ㎡를 붙여 주세요.` };
  return { value: n };
}

// 도로명 주소: 동·호수 같은 세대 정보는 받지 않는다
function parseAddr(raw) {
  const s = raw.trim().replace(/\s+/g, ' ');
  if (!s) return { value: '' };
  if (s.length > 60) return { error: '주소는 60자 이하로 적어 주세요.' };
  if (/\d+\s*호|\d+\s*동\s*\d+/.test(s)) return { error: '동·호수는 빼고 건물 번호까지만 적어 주세요(예: 서울 동대문구 휘경로 20).' };
  if (!/\d/.test(s)) return { error: '건물 번호까지 적어 주세요(예: 휘경로 20). 번호가 없으면 위치를 정확히 찾기 어려워요.' };
  return { value: s };
}

function areaText(a) {
  return `${a}평(${(a * M2_PER_PYEONG).toFixed(1)}㎡)`;
}

// '투룸 · 오피스텔 · 7.5평(24.8㎡)'
function specText(l) {
  const parts = [];
  if (l.rooms) parts.push(ROOMS[l.rooms]);
  if (l.btype) parts.push(BTYPES[l.btype]);
  if (l.area != null) parts.push(areaText(l.area));
  return parts.join(' · ');
}

function parseMinutes(raw, top, ex) {
  const s = raw.trim().replace(/분$/, '');
  if (s === '') return { value: null };
  if (!/^\d+$/.test(s)) return { error: `${top} 분 단위 숫자만 입력하세요(예: ${ex}). 모르면 비워 두세요.` };
  const n = Number(s);
  if (n > MAX_MINUTES) return { error: `${top} ${MAX_MINUTES}분 이하로 입력하세요. 걸어서 가기 어려운 거리면 비워 두세요.` };
  return { value: n };
}

// 기본 정보·위치를 한 폼에서 검사합니다
function validateDetail(form, excludeId) {
  const base = validateForm(form, excludeId);
  const ref = validateRef(form);
  return { values: { ...base.values, ...ref.values }, errors: { ...base.errors, ...ref.errors } };
}

function validateRef(form) {
  const errors = {};
  const values = {};
  const place = form.elements.place.value.trim();
  if (place.length > 20) errors.place = '동네는 20자 이하로 적어 주세요.';
  else if (DETAIL_ADDRESS.test(place)) errors.place = '번지·호수·도로명 번호 같은 상세 주소는 적지 않아요. 동 이름까지만 적어 주세요(예: 이문동).';
  values.place = place;
  const school = parseMinutes(form.elements.school.value, '학교까지 도보 시간은', 7);
  const station = parseMinutes(form.elements.station.value, '역까지 도보 시간은', 5);
  if (school.error) errors.school = school.error;
  else values.school = school.value;
  if (station.error) errors.station = station.error;
  else values.station = station.value;
  return { values, errors };
}

let toastTimer = null;

// 화면 아래에 잠깐 떴다가 사라지는 알림. 화면 읽기 프로그램에도 읽힌다.
function showToast(msg, ok = true) {
  const el = $('#toast');
  clearTimeout(toastTimer);
  el.textContent = msg;
  el.classList.toggle('toast-error', !ok);
  el.classList.remove('show');
  void el.offsetWidth; // 같은 알림이 연달아 와도 애니메이션을 다시 시작
  el.classList.add('show');
  toastTimer = setTimeout(() => el.classList.remove('show'), ok ? 1600 : 4000);
}

const SAVE_FAILED = '저장하지 못했어요. 화면 위쪽 안내를 확인해 주세요.';

function flashNotice(box, ok, okMsg) {
  if (ok) {
    box.hidden = true;
    showToast(`✓ ${okMsg}`);
    return;
  }
  box.className = 'notice notice-error';
  box.textContent = '바뀐 정보를 저장하지 못했어요. 위 경고를 확인해 주세요.';
  box.hidden = false;
  showToast(SAVE_FAILED, false);
}

function showFormErrors(form, prefix, errors) {
  const box = document.getElementById(`${form.id}-error`);
  box.className = 'notice notice-error';
  const keys = Object.keys(errors);
  const fields = [...form.elements].filter((el) => el.tagName === 'INPUT' && el.name).map((el) => el.name);
  for (const key of fields) {
    const input = form.elements[key];
    const errEl = document.getElementById(`${prefix}-${key}-err`);
    if (errors[key]) {
      input.setAttribute('aria-invalid', 'true');
      errEl.textContent = errors[key];
    } else {
      input.removeAttribute('aria-invalid');
      errEl.textContent = '';
    }
  }
  if (keys.length) {
    box.textContent = `입력을 확인해 주세요: ${keys.length}개 항목에 문제가 있어요. 각 칸 아래 안내를 보고 고친 뒤 다시 눌러 주세요.`;
    box.hidden = false;
    form.elements[keys[0]].focus();
  } else {
    box.hidden = true;
    box.textContent = '';
  }
}

/* ---------- 목록·비교 화면 ---------- */

function sortedListings() {
  const withScore = state.listings.map((l) => ({ l, s: scoreOf(l) }));
  const monthly = (x) => x.l.rent + x.l.fee;
  const minutes = (v) => (v == null ? Infinity : v);
  const sorters = {
    score: (a, b) => VERDICTS[a.s.verdict].rank - VERDICTS[b.s.verdict].rank || b.s.score - a.s.score || monthly(a) - monthly(b),
    monthly: (a, b) => monthly(a) - monthly(b) || b.s.score - a.s.score,
    deposit: (a, b) => a.l.deposit - b.l.deposit || b.s.score - a.s.score,
    school: (a, b) => minutes(a.l.school) - minutes(b.l.school) || b.s.score - a.s.score,
    place: (a, b) => toFirstPlace(a.l) - toFirstPlace(b.l) || b.s.score - a.s.score,
    recent: (a, b) => b.l.createdAt - a.l.createdAt,
  };
  return withScore.sort(sorters[state.sort] || sorters.score);
}

function verdictNote(s) {
  if (s.verdict === 'fail') return `문제 ${s.failed.length}개`;
  if (s.verdict === 'hold') return `필수 미확인 ${s.unknown.length}개`;
  return '필수 모두 확인';
}

// 첫 번째 기준 장소까지 거리(m). 핀이나 장소가 없으면 맨 뒤로.
function toFirstPlace(l) {
  const p = state.places[0];
  return p && hasPin(l) ? distanceM(l, p) : Infinity;
}

function placeLine(l, p) {
  return `<span class="ref-dist">${PLACE_KINDS[p.kind].icon} ${esc(p.name)} <b>${distanceText(distanceM(l, p))}</b></span>`;
}

function refText(l) {
  const parts = [];
  if (l.place) parts.push(esc(l.place));
  if (l.school != null) parts.push(`학교까지 도보 ${l.school}분`);
  if (l.station != null) parts.push(`역까지 도보 ${l.station}분`);
  const dists = hasPin(l) ? state.places.map((p) => placeLine(l, p)).join('') : '';
  if (!parts.length && !dists) return '입력 안 함 · 매물을 열어 기본 정보·위치에서 입력';
  return parts.join(' · ') + dists;
}

function renderCompare() {
  const body = $('#compare-body');
  if (!state.listings.length) {
    body.innerHTML = `
      <div class="empty">
        <strong>아직 비교할 매물이 없어요.</strong>
        위 ‘매물 추가’에서 보고 온 방의 이름과 보증금·월세를 입력하면 체크리스트가 만들어져요.
        <div class="btn-row" style="margin-top:12px"><button type="button" class="btn btn-demo" data-demo>매물 예시 불러오기</button></div>
      </div>`;
    return;
  }
  const rows = sortedListings();
  const passed = rows.filter((r) => r.s.verdict === 'pass' && r.s.rated);
  const bestScore = passed.length ? Math.max(...passed.map((r) => r.s.score)) : -1;
  const chosenId = readChosen();
  const cards = rows.map(({ l, s }) => {
    const best = s.verdict === 'pass' && s.rated && s.score === bestScore;
    const chosen = l.id === chosenId;
    const reasons = s.verdict === 'fail' ? s.failed : s.verdict === 'hold' ? s.unknown : [];
    const p = s.parts;
    return `
      <li class="listing-card verdict-${s.verdict} ${best ? 'best' : ''} ${chosen ? 'chosen' : ''}">
        ${l.photos.length ? `<div class="lc-photo"><img data-photo="${esc(l.photos[0])}" alt="" loading="lazy">${l.photos.length > 1 ? `<span class="lc-photo-count">사진 ${l.photos.length}</span>` : ''}</div>` : ''}
        <div class="lc-head">
          <h3 class="lc-name"><a href="#/listing/${encodeURIComponent(l.id)}" data-id="${esc(l.id)}">${esc(l.name)}</a></h3>
          ${gradeBadge(s)}
        </div>
        ${specText(l) ? `<p class="lc-spec">${esc(specText(l))}</p>` : ''}
        <div class="lc-tags">
          ${chosen ? '<span class="badge-chosen">계약 준비 중</span>' : ''}
          ${best ? '<span class="badge-best">추천</span>' : ''}
          <span class="verdict v-${s.verdict}">${VERDICTS[s.verdict].label}</span>
          <span class="note" ${reasons.length ? `title="${esc(reasons.join(', '))}"` : ''}>${verdictNote(s)}</span>
        </div>
        <div>
          <div class="lc-score"><strong>${s.score}</strong><span>/ 100점 · 확인 ${s.answered}/${s.total}</span></div>
          <div class="bar" aria-hidden="true"><span style="width:${s.score}%"></span></div>
        </div>
        <dl class="stat-grid">
          <div class="stat"><dt>중요</dt><dd>${p.important.done ? p.important.points : '–'}<small> / ${p.important.max}</small></dd></div>
          <div class="stat"><dt>있으면 좋음</dt><dd>${p.nice.done ? p.nice.points : '–'}<small> / ${p.nice.max}</small></dd></div>
          <div class="stat"><dt>보증금</dt><dd>${formatMan(l.deposit)}</dd></div>
          <div class="stat"><dt>월 고정비</dt><dd>${formatMan(l.rent + l.fee)}${l.fee ? `<small> (${l.rent}+${l.fee})</small>` : ''}</dd></div>
        </dl>
        <p class="ref-box"><b>위치 참고 (점수와 무관)</b>${refText(l)}</p>
        <div class="lc-actions">
          <button type="button" class="btn ${chosen ? '' : 'btn-primary'}" data-prepare="${esc(l.id)}">${chosen ? '계약 준비 이어서 하기' : '이 집으로 정했어요'}</button>
          <button type="button" class="btn btn-danger" data-delete="${esc(l.id)}" aria-label="${esc(l.name)} 매물 삭제">매물 삭제하기</button>
        </div>
      </li>`;
  }).join('');

  body.innerHTML = `
    <ul class="listing-grid" role="list" aria-label="매물 ${rows.length}개, ${esc($('#sort-select').selectedOptions[0].textContent)}">
      ${cards}
    </ul>`;
  hydratePhotos(body);
}

function renderListView() {
  renderCompare();
  renderPlacesCard();
}

/* ---------- 계약 준비 화면: 고른 집 요약 ---------- */

function renderContractHome() {
  const el = $('#contract-home');
  const listing = state.loaded ? findListing(readChosen()) : null;
  // 매물을 다 읽기 전에는 계약 쪽 금액을 건드리지 않아요(계약 화면이 저장소에서 직접 읽어 둠)
  if (state.loaded) window.zipkimiContract?.setChosen(listing || null);
  if (!listing) {
    el.innerHTML = `
      <div class="notice notice-info">
        <p><strong>아직 고른 집이 없어서 예시 계약으로 보여 드려요.</strong> 매물 상세 맨 아래 ‘이 집으로 정했어요’를 누르면 그 집 금액으로 바뀌어요.</p>
        <div class="btn-row"><a class="btn" href="#/">매물 비교로 가기</a></div>
      </div>`;
    return;
  }
  const s = scoreOf(listing);
  // 필수 항목: 다 확인했으면 '완료', 미확인·문제 있음이 있으면 '확인 필요'(누르면 체크리스트 열기)
  const href = `#/listing/${encodeURIComponent(listing.id)}`;
  const essDone = !s.unknown.length && !s.failed.length;
  const ess = essDone
    ? '<p class="ess-status ess-ok">필수 항목 확인 완료</p>'
    : `<a class="ess-status ess-need" href="${href}">필수 항목 확인 필요 <span aria-hidden="true">→</span></a>`;
  const warn = s.verdict === 'fail'
    ? `<div class="notice notice-error"><p><strong>필수 항목에 ‘문제 있음’이 있어요.</strong> ${esc(s.failed.join(', '))}. 계약하기 전에 꼭 다시 확인하세요.</p></div>`
    : '';
  el.innerHTML = `
    <section class="card home-card" aria-labelledby="home-title">
      <div class="lc-head">
        <h3 id="home-title" class="lc-name">${esc(listing.name)}</h3>
        ${gradeBadge(s)}
      </div>
      <div class="lc-tags">
        <span class="verdict-pill v-${s.verdict}">${VERDICTS[s.verdict].label}</span>
        <span class="note">체크리스트 ${s.score}점</span>
      </div>
      ${ess}
      ${warn}
      <div class="btn-row home-actions">
        ${essDone ? `<a class="link" href="${href}">매물 체크리스트 열기</a>` : ''}
        <a class="link" href="#/">다른 집 고르기</a>
      </div>
    </section>`;
}

// 매물 비교에서 고른 집을 계약 준비로 넘긴다
function prepareContract(listing) {
  writeChosen(listing.id);
  if (window.zipkimiContract) window.zipkimiContract.fill(listing);
  location.hash = '#/contract';
  showToast('✓ 이 집으로 계약 준비를 시작해요');
}

// 시연용 '매물 예시 불러오기': 체크리스트를 다 채운 가상 매물 하나를 비교 목록에 넣습니다.
// 계약 준비는 그 카드의 '이 집으로 정했어요'로 시작해요. 이미 있으면 새로 만들지 않고 그 카드를 보여 줍니다.
const DEMO_ID = 'demo-listing';
const DEMO_LISTING = {
  name: '예시 · 이문동 3층 남향',
  deposit: 1000, rent: 50, fee: 7,
  place: '이문동', school: 8, station: 5,
  rooms: 'one', btype: 'dagagu', area: 6, lat: 37.594, lng: 127.058, photos: [],
  answers: {
    // 1단계 필수: 모두 확인 완료 → 통과
    'move-in-report': 'good', 'fixed-date': 'good', registry: 'good', 'owner-match': 'good', residential: 'good',
    // 2단계 중요
    pressure: 'good', drain: 'good', toilet: 'good', 'hot-water': 'okay', mold: 'good', sunlight: 'good',
    ventilation: 'good', heating: 'good', noise: 'okay', entrance: 'good', 'door-lock': 'good', 'night-street': 'okay', bugs: 'good',
    // 3단계 있으면 좋음
    'drain-smell': 'good', draft: 'okay', 'street-noise': 'okay', 'window-guard': 'good', appliances: 'good',
    outlets: 'okay', storage: 'bad', trash: 'good', 'fee-detail': 'okay',
  },
};
function loadDemoListing() {
  let listing = findListing(DEMO_ID);
  const existed = !!listing;
  if (!listing) {
    if (state.listings.length >= MAX_LISTINGS) {
      setAppStatus(`<div class="notice notice-warn"><p>매물은 최대 ${MAX_LISTINGS}개까지 저장할 수 있어요. 매물을 하나 지운 뒤 다시 눌러 주세요.</p></div>`);
      return;
    }
    const now = Date.now();
    listing = { id: DEMO_ID, ...DEMO_LISTING, answers: { ...DEMO_LISTING.answers }, createdAt: now, updatedAt: now };
    state.listings.push(listing);
    save();
  }
  const showCard = () => {
    setAppStatus(`<div class="notice notice-info"><p>${existed ? '예시 매물이 이미 목록에 있어요.' : '예시 매물을 불러왔어요.'} ‘${esc(listing.name)}’ 카드의 <strong>이 집으로 정했어요</strong>를 누르면 계약 준비가 시작돼요.</p></div>`);
    const btn = document.querySelector(`#compare-body [data-prepare="${CSS.escape(DEMO_ID)}"]`);
    if (btn) {
      btn.closest('.listing-card').scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      btn.focus({ preventScroll: true });
    }
  };
  if (location.hash === '#/' || location.hash === '') {
    route(); // 이미 비교 화면이면 hashchange가 없으니 직접 다시 그립니다
    showCard();
  } else {
    location.hash = '#/';
    setTimeout(showCard, 0); // hashchange가 안내를 지운 뒤에 띄웁니다
  }
  showToast(existed ? '예시 매물이 이미 있어요' : '✓ 예시 매물을 불러왔어요');
}

// 매물 카드와 상세 화면의 삭제 버튼이 함께 씁니다
function deleteListing(listing) {
  if (!confirm(`‘${listing.name}’ 매물을 삭제할까요? 체크한 내용도 함께 지워지고 되돌릴 수 없어요.`)) return;
  state.listings = state.listings.filter((l) => l.id !== listing.id);
  if (readChosen() === listing.id) writeChosen(null);
  save();
  listing.photos.forEach(forgetPhotoURL);
  deletePhotos(listing.photos).catch(() => { /* 사진 저장소를 못 쓰면 지울 것도 없다 */ });
  currentId = null;
  const done = () => setAppStatus(`<div class="notice notice-info"><p>‘${esc(listing.name)}’ 매물을 삭제했어요.</p></div>`);
  if (location.hash === '#/' || location.hash === '') {
    route(); // 이미 비교 화면이면 hashchange가 없으니 직접 다시 그립니다
    done();
    $('#app-status').scrollIntoView({ block: 'nearest' });
  } else {
    location.hash = '#/';
    setTimeout(done, 0);
  }
}

/* ---------- 상세(체크리스트) 화면 ---------- */

function findListing(id) {
  return state.listings.find((l) => l.id === id);
}

function updateDetailScore(listing) {
  const s = scoreOf(listing);
  const saved = state.storageOK ? '저장됨' : '저장 안 됨';
  const pill = $('#detail-score');
  pill.className = `score-pill pill-${s.verdict}`;
  // 좁은 화면에서는 판정·점수·등급만 보이고 나머지는 숨긴다(화면 읽기 프로그램은 전부 읽음).
  pill.innerHTML = `<b>${VERDICTS[s.verdict].label}</b> ${s.score}점${s.rated ? ` · ${s.grade}` : ''}<span class="sm-hide"> · 확인 ${s.answered}/${s.total} · ${saved}</span>`;

  // PC 옆 패널의 점수 요약
  const p = s.parts;
  const reasons = s.verdict === 'fail' ? s.failed : s.verdict === 'hold' ? s.unknown : [];
  $('#side-score').innerHTML = `
    <div class="lc-head">
      <span class="verdict v-${s.verdict}">${VERDICTS[s.verdict].label}</span>
      ${gradeBadge(s)}
    </div>
    <div>
      <div class="lc-score"><strong>${s.score}</strong><span>/ 100점</span></div>
      <div class="bar" aria-hidden="true"><span style="width:${s.score}%"></span></div>
    </div>
    <dl class="stat-grid">
      <div class="stat"><dt>중요</dt><dd>${p.important.done ? p.important.points : '–'}<small> / ${p.important.max}</small></dd></div>
      <div class="stat"><dt>있으면 좋음</dt><dd>${p.nice.done ? p.nice.points : '–'}<small> / ${p.nice.max}</small></dd></div>
      <div class="stat"><dt>필수 확인</dt><dd>${p.essential.done}<small> / ${p.essential.count}</small></dd></div>
      <div class="stat"><dt>전체 확인</dt><dd>${s.answered}<small> / ${s.total}</small></dd></div>
    </dl>
    ${reasons.length ? `<p class="note">${s.verdict === 'fail' ? '문제' : '미확인'}: ${esc(reasons.join(', '))}</p>` : ''}
    ${state.storageOK ? '' : '<p class="autosave-side autosave-off"><span class="autosave-dot" aria-hidden="true"></span>이 브라우저에서는 저장되지 않아요</p>'}`;
  for (const tier of state.checklist.tiers) {
    const el = document.getElementById(`tier-score-${tier.id}`);
    if (!el) continue;
    const p = s.parts[tier.id];
    el.textContent = isGate(tier)
      ? `${VERDICTS[s.verdict].label} · 확인 ${p.done}/${p.count}`
      : `${p.done ? p.points : '–'}/${p.max}점 · 확인 ${p.done}/${p.count}`;
  }
}

function renderDetail(listing) {
  $('#detail-title').textContent = listing.name;
  const form = $('#edit-form');
  form.elements.name.value = listing.name;
  form.elements.deposit.value = listing.deposit;
  form.elements.rent.value = listing.rent;
  form.elements.fee.value = listing.fee || '';
  form.elements.place.value = listing.place;
  form.elements.school.value = listing.school ?? '';
  form.elements.station.value = listing.station ?? '';
  form.elements.rooms.value = listing.rooms;
  form.elements.btype.value = listing.btype;
  form.elements.area.value = listing.area ?? '';
  showFormErrors(form, 'e', {});
  renderPhotos(listing);
  $('#a-addr').value = listing.addr;
  setAddrError('');
  $('#addr-results').innerHTML = '';
  renderPin(listing);
  const chosen = readChosen() === listing.id;
  $('#prepare-btn').textContent = chosen ? '계약 준비 이어서 하기' : '이 집으로 정했어요';
  $('#prepare-title').textContent = chosen ? '이 집으로 계약 준비 중이에요' : '이 집으로 정했나요?';
  $('#prepare-help').textContent = chosen
    ? '여기서 고친 금액은 계약 준비에도 그대로 반영돼요.'
    : '이 매물의 보증금·월세·관리비로 계약 준비를 시작해요. 계약일부터 입주 후까지 할 일을 날짜순으로 정리해 드려요.';

  const { scale, gateLabels } = state.checklist;
  const scoredOptions = [
    { v: 'good', label: scale.good.label, cls: 'c-good' },
    { v: 'okay', label: scale.okay.label, cls: 'c-okay' },
    { v: 'bad', label: scale.bad.label, cls: 'c-bad' },
    { v: '', label: '미확인', cls: 'c-none' },
  ];
  const gateOptions = [
    { v: 'good', label: gateLabels.good, cls: 'c-good' },
    { v: 'bad', label: gateLabels.bad, cls: 'c-bad' },
    { v: '', label: '미확인', cls: 'c-none' },
  ];
  $('#checklist-body').innerHTML = state.checklist.tiers.map((tier) => {
    const options = isGate(tier) ? gateOptions : scoredOptions;
    return `
    <div class="category tier-${esc(tier.id)}">
      <div class="category-head">
        <h4>${esc(tier.name)}</h4>
        <span id="tier-score-${esc(tier.id)}"></span>
      </div>
      <p class="tier-desc">${esc(tier.desc || '')}</p>
      ${tier.items.map((it) => {
        const saved = listing.answers[it.id] || '';
        const cur = options.some((o) => o.v === saved) ? saved : '';
        const hintId = `hint-${esc(it.id)}`;
        return `
          <fieldset class="item" aria-describedby="${hintId}">
            <legend>${esc(it.text)} ${it.area ? `<span class="area-tag">${esc(it.area)}</span>` : ''}</legend>
            <p class="hint" id="${hintId}">${esc(it.hint || '')}</p>
            <div class="choices">
              ${options.map((o) => `
                <label class="choice">
                  <input type="radio" name="q-${esc(it.id)}" value="${o.v}" data-item="${esc(it.id)}" ${cur === o.v ? 'checked' : ''}>
                  <span class="${o.cls}">${esc(o.label)}</span>
                </label>`).join('')}
            </div>
          </fieldset>`;
      }).join('')}
    </div>`;
  }).join('');
  updateDetailScore(listing);
}

/* ---------- 사진 ---------- */

// root 안의 img[data-photo]에 저장된 사진을 채운다
async function hydratePhotos(root) {
  for (const img of root.querySelectorAll('img[data-photo]')) {
    try {
      const url = await photoURL(img.dataset.photo);
      if (url) img.src = url;
      else img.parentElement.classList.add('photo-missing');
    } catch {
      img.parentElement.classList.add('photo-missing');
    }
  }
}

function renderPhotos(listing) {
  const grid = $('#photo-grid');
  const ids = listing.photos;
  const full = ids.length >= MAX_PHOTOS;
  $('#photo-input').disabled = full;
  $('#photo-count').textContent = full ? `최대 ${MAX_PHOTOS}장까지 넣었어요` : `${ids.length}/${MAX_PHOTOS}장`;
  if (!ids.length) {
    grid.innerHTML = '<p class="note photo-empty">아직 사진이 없어요. 방·창밖·욕실·현관처럼 비교할 때 볼 곳을 찍어 두세요.</p>';
    return;
  }
  grid.innerHTML = ids.map((id, i) => `
    <figure class="photo">
      <button type="button" class="photo-open" data-open-photo="${esc(id)}" aria-label="사진 ${i + 1} 크게 보기"><img data-photo="${esc(id)}" alt=""></button>
      <button type="button" class="photo-del" data-del-photo="${esc(id)}" aria-label="사진 ${i + 1} 지우기"><span aria-hidden="true">×</span></button>
    </figure>`).join('');
  hydratePhotos(grid);
}

async function addPhotos(listing, files) {
  const room = MAX_PHOTOS - listing.photos.length;
  const take = files.slice(0, room);
  $('#photo-count').textContent = '사진을 줄여서 저장하는 중…';
  let added = 0;
  let failMsg = '';
  for (const f of take) {
    try {
      const blob = await compressImage(f);
      const id = `${listing.id}-${newId()}`;
      await putPhoto(id, blob);
      listing.photos.push(id);
      added += 1;
    } catch (err) {
      failMsg = err.message || '사진을 저장하지 못했어요.';
    }
  }
  if (added) {
    listing.updatedAt = Date.now();
    save();
  }
  if (currentId === listing.id) renderPhotos(listing);
  if (failMsg) showToast(added ? `${added}장만 저장했어요. ${failMsg}` : failMsg, false);
  else if (files.length > room) showToast(`사진은 매물마다 ${MAX_PHOTOS}장까지예요. ${added}장만 추가했어요.`, false);
  else showToast(`✓ 사진 ${added}장을 저장했어요`);
}

async function removePhoto(listing, id) {
  if (!confirm('이 사진을 지울까요? 되돌릴 수 없어요.')) return;
  listing.photos = listing.photos.filter((x) => x !== id);
  listing.updatedAt = Date.now();
  save();
  forgetPhotoURL(id);
  deletePhotos([id]).catch(() => {});
  renderPhotos(listing);
  showToast('✓ 사진을 지웠어요');
}

async function openPhoto(id) {
  const url = await photoURL(id).catch(() => null);
  if (!url) return;
  const dlg = $('#photo-viewer');
  $('#photo-viewer-img').src = url;
  if (typeof dlg.showModal === 'function') dlg.showModal();
  else window.open(url, '_blank', 'noopener');
}

/* ---------- 지도 ---------- */

const maps = { compare: null, compareLayer: null, pin: null, pinLayer: null };

function homeIcon(L, label) {
  return L.divIcon({ className: 'pin pin-home', html: `<span>${esc(label)}</span>`, iconSize: [30, 30], iconAnchor: [15, 15] });
}

function placeIcon(L, p) {
  return L.divIcon({ className: 'pin pin-place', html: `<span aria-hidden="true">${PLACE_KINDS[p.kind].icon}</span>`, iconSize: [34, 34], iconAnchor: [17, 17] });
}

function fitTo(map, pts, singleZoom) {
  if (!pts.length) map.setView(SEOUL, 12);
  else if (pts.length === 1) map.setView(pts[0], singleZoom);
  else map.fitBounds(pts, { padding: [36, 36], maxZoom: 16 });
}

function addPlaceMarkers(L, layer, pts) {
  for (const p of state.places) {
    L.marker([p.lat, p.lng], { icon: placeIcon(L, p), title: `${PLACE_KINDS[p.kind].label}: ${p.name}` })
      .bindTooltip(esc(p.name), { direction: 'top', offset: [0, -14] })
      .addTo(layer);
    pts.push([p.lat, p.lng]);
  }
}

// 지도 라이브러리를 불러온다. 실패하면 지도 자리에 안내를 보여 준다.
async function leafletFor(el) {
  try {
    const L = await loadLeaflet();
    el.querySelector('.map-error')?.remove();
    return L;
  } catch (e) {
    if (!el.querySelector('.map-error')) el.insertAdjacentHTML('afterbegin', `<p class="map-error">${esc(e.message)} 거리 비교는 저장된 위치로 계속 볼 수 있어요.</p>`);
    return null;
  }
}

// 상세 화면: 이 매물 핀 + 기준 장소
async function renderPin(listing, refit = true) {
  $('#pin-clear').hidden = !hasPin(listing);
  renderPinDist(listing);
  const el = $('#pin-map');
  const L = await leafletFor(el);
  if (!L || currentId !== listing.id) return;
  if (!maps.pin) {
    maps.pin = createMap(L, el);
    maps.pinLayer = L.layerGroup().addTo(maps.pin);
  }
  maps.pin.invalidateSize();
  maps.pinLayer.clearLayers();
  const pts = [];
  addPlaceMarkers(L, maps.pinLayer, pts);
  if (hasPin(listing)) {
    L.marker([listing.lat, listing.lng], { icon: homeIcon(L, '집'), title: '이 매물 위치' }).addTo(maps.pinLayer);
  }
  if (refit) fitTo(maps.pin, hasPin(listing) ? [[listing.lat, listing.lng]] : pts, 15);
}

function renderPinDist(listing) {
  const el = $('#pin-dist');
  if (!state.places.length) {
    el.innerHTML = '<p class="note">학교·직장을 저장하면 여기서 거리를 바로 볼 수 있어요.</p>';
  } else if (!hasPin(listing)) {
    el.innerHTML = '<p class="note">도로명 주소로 찾으면 기준 장소까지 거리가 나와요.</p>';
  } else {
    el.innerHTML = state.places.map((p) => placeLine(listing, p)).join('');
  }
  if (hasPin(listing) && !listing.precise) {
    el.insertAdjacentHTML('beforeend', '<p class="note addr-warn">건물 번호까지는 못 찾고 도로 위치로 표시했어요. 거리가 실제와 다를 수 있어요. 시·구 이름까지 붙여(예: 서울 성북구 화랑로 211) 다시 찾아 보세요.</p>');
  }
}

/* ---------- 도로명 주소로 위치 찾기 ---------- */

let addrResults = [];

function setAddrError(msg) {
  const input = $('#a-addr');
  $('#a-addr-err').textContent = msg;
  if (msg) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function applyLocation(listing, addr, r) {
  listing.addr = addr;
  listing.lat = roundCoord(r.lat);
  listing.lng = roundCoord(r.lng);
  listing.precise = r.precise;
  listing.updatedAt = Date.now();
  const ok = save();
  if (currentId === listing.id) {
    $('#addr-results').innerHTML = '';
    renderPin(listing);
  }
  if (!ok) showToast(SAVE_FAILED, false);
  else if (r.precise) showToast('✓ 주소로 위치를 찾았어요');
  else showToast('도로 위치까지만 찾았어요. 거리가 실제와 다를 수 있어요', false);
}

// auto: 매물 추가 때처럼 고를 화면이 없으면 가장 맞는 결과를 바로 쓴다
async function locateByAddress(listing, addr, auto = false) {
  const box = $('#addr-results');
  const here = () => currentId === listing.id;
  if (here()) box.innerHTML = '<p class="note"><span class="spinner spinner-sm" aria-hidden="true"></span> 주소를 찾는 중…</p>';
  let results;
  try {
    results = await searchPlace(addr);
  } catch (e) {
    if (here()) box.innerHTML = `<p class="field-error">${esc(e.message)}</p>`;
    else showToast(e.message, false);
    return;
  }
  if (!results.length) {
    // 주소 글자는 남겨 두고 위치만 비운다
    listing.addr = addr;
    listing.updatedAt = Date.now();
    save();
    const msg = '이 주소를 찾지 못했어요. 시·구 이름을 붙이고 건물 번호가 맞는지 확인해 주세요(예: 서울 동대문구 휘경로 20).';
    if (here()) box.innerHTML = `<p class="field-error">${msg}</p>`;
    else showToast('주소를 찾지 못했어요. 매물을 열어 다시 찾아 주세요', false);
    return;
  }
  // 건물까지 맞은 곳이 여러 개일 때만 고르게 한다(도로 조각만 여러 개면 골라도 의미가 없음)
  const precise = results.filter((r) => r.precise);
  // 같은 건물 안 가게들처럼 100m 안에 모인 결과는 한 곳으로 본다
  const spread = precise.some((r) => distanceM(r, precise[0]) > 100);
  if (auto || precise.length <= 1 || !spread) {
    applyLocation(listing, addr, precise[0] || results[0]);
    return;
  }
  addrResults = precise;
  if (!here()) return;
  box.innerHTML = `
    <p class="note">비슷한 곳이 여러 개예요. 맞는 곳을 골라 주세요.</p>
    <ul class="result-list" role="list">
      ${precise.map((r, i) => `<li><button type="button" class="result-btn" data-addr-result="${i}"><b>${esc(r.name)}</b><small>${esc(r.label)}</small></button></li>`).join('')}
    </ul>`;
  box.querySelector('.result-btn').focus();
}

// 비교 화면: 기준 장소 목록 + 지도 + 거리표
async function renderPlacesCard() {
  renderPlacesList();
  renderDistTable();
  const el = $('#compare-map');
  const L = await leafletFor(el);
  if (!L || document.body.dataset.view !== 'list') return;
  if (!maps.compare) {
    maps.compare = createMap(L, el);
    maps.compareLayer = L.layerGroup().addTo(maps.compare);
  }
  maps.compare.invalidateSize();
  maps.compareLayer.clearLayers();
  const pts = [];
  addPlaceMarkers(L, maps.compareLayer, pts);
  pinnedRows().forEach(({ l }, i) => {
    L.marker([l.lat, l.lng], { icon: homeIcon(L, String(i + 1)), title: l.name })
      .bindPopup(`<a href="#/listing/${encodeURIComponent(l.id)}">${esc(l.name)}</a>${specText(l) ? `<br>${esc(specText(l))}` : ''}`)
      .addTo(maps.compareLayer);
    pts.push([l.lat, l.lng]);
  });
  fitTo(maps.compare, pts, 14);
}

function pinnedRows() {
  return state.listings.length ? sortedListings().filter(({ l }) => hasPin(l)) : [];
}

function renderPlacesList() {
  const list = $('#places-list');
  list.innerHTML = state.places.map((p, i) => `
    <li class="place-chip">
      <span aria-hidden="true">${PLACE_KINDS[p.kind].icon}</span>
      <span><span class="visually-hidden">${PLACE_KINDS[p.kind].label}: </span>${esc(p.name)}</span>
      ${i === 0 ? '<small class="base-badge">비교 기준</small>' : `<button type="button" class="chip-base" data-base-place="${esc(p.id)}">기준으로</button>`}
      <button type="button" class="chip-del" data-del-place="${esc(p.id)}" aria-label="${esc(p.name)} 기준 장소 지우기"><span aria-hidden="true">×</span></button>
    </li>`).join('');
  const full = state.places.length >= MAX_PLACES;
  for (const el of $('#place-form').elements) el.disabled = full;
  if (full) $('#place-results').innerHTML = `<p class="note">기준 장소는 ${MAX_PLACES}개까지 저장할 수 있어요. 하나를 지우면 다시 추가할 수 있어요.</p>`;
}

function renderDistTable() {
  const el = $('#dist-table');
  if (!state.listings.length) { el.innerHTML = ''; return; }
  const rows = pinnedRows();
  const unpinned = state.listings.filter((l) => !hasPin(l));
  const missing = unpinned.length
    ? `<p class="note">위치가 없는 매물 ${unpinned.length}개: ${unpinned.map((l) => `<a class="link-btn" href="#/listing/${encodeURIComponent(l.id)}">${esc(l.name)}</a>`).join(', ')}. 매물을 열어 ‘위치(도로명 주소)’에 주소를 적어 주세요.</p>`
    : '';
  if (!state.places.length || !rows.length) {
    el.innerHTML = (state.places.length ? '' : '<p class="note">학교나 직장을 저장하면 매물별 거리 비교표가 나와요.</p>') + missing;
    return;
  }
  const best = state.places.map((p) => Math.min(...rows.map(({ l }) => distanceM(l, p))));
  el.innerHTML = `
    <div class="table-scroll">
      <table class="dist-table">
        <caption class="visually-hidden">매물별 기준 장소까지 거리(직선거리 어림)</caption>
        <thead><tr><th scope="col">매물</th>${state.places.map((p, i) => `<th scope="col">${PLACE_KINDS[p.kind].icon} ${esc(p.name)}${i === 0 && state.places.length > 1 ? ' <span class="base-badge">기준</span>' : ''}</th>`).join('')}</tr></thead>
        <tbody>
          ${rows.map(({ l }, i) => `
            <tr>
              <th scope="row"><span class="pin-num" aria-hidden="true">${i + 1}</span> <a href="#/listing/${encodeURIComponent(l.id)}">${esc(l.name)}</a></th>
              ${state.places.map((p, j) => {
                const m = distanceM(l, p);
                const top = rows.length > 1 && m === best[j];
                return `<td class="${top ? 'dist-best' : ''}">${distanceText(m)}${top ? '<span class="visually-hidden"> (가장 가까움)</span>' : ''}</td>`;
              }).join('')}
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
    ${missing}`;
}

function placeName() {
  const input = $('#p-name');
  const name = input.value.trim();
  if (!name) {
    $('#place-results').innerHTML = '<p class="field-error">장소 이름을 먼저 적어 주세요(예: 한국외대 서울캠퍼스).</p>';
    input.focus();
    return null;
  }
  return name;
}

function addPlace(name, lat, lng) {
  if (state.places.length >= MAX_PLACES) return;
  const kind = $('#p-kind').value;
  state.places.push({ id: newId(), name: name.slice(0, 20), kind: Object.hasOwn(PLACE_KINDS, kind) ? kind : 'other', lat: roundCoord(lat), lng: roundCoord(lng) });
  const ok = savePlaces();
  // 첫 기준 장소를 저장하면 그 장소 가까운 순으로 바로 비교
  if (state.places.length === 1) {
    state.sort = 'place';
    $('#sort-select').value = 'place';
  }
  $('#p-name').value = '';
  $('#place-results').innerHTML = '';
  renderListView();
  showToast(ok ? `✓ ‘${name}’을 기준 장소로 저장했어요` : SAVE_FAILED, ok);
}

let searchResults = [];

async function runPlaceSearch() {
  const name = placeName();
  if (!name) return;
  const box = $('#place-results');
  box.innerHTML = '<p class="note"><span class="spinner spinner-sm" aria-hidden="true"></span> 찾는 중…</p>';
  try {
    searchResults = await searchPlace(name, 'place');
  } catch (e) {
    box.innerHTML = `<p class="field-error">${esc(e.message)}</p>`;
    return;
  }
  if (!searchResults.length) {
    box.innerHTML = '<p class="note">검색 결과가 없어요. 이름을 짧게 바꾸거나 도로명 주소(예: 서울 동대문구 이문로 107)로 찾아 주세요.</p>';
    return;
  }
  box.innerHTML = `
    <p class="note">맞는 곳을 고르면 ‘${esc(name)}’ 이름으로 저장해요.</p>
    <ul class="result-list" role="list">
      ${searchResults.map((r, i) => `<li><button type="button" class="result-btn" data-result="${i}"><b>${esc(r.name)}</b><small>${esc(r.label)}</small></button></li>`).join('')}
    </ul>`;
  box.querySelector('.result-btn').focus();
}

/* ---------- 화면 전환 ---------- */

let currentId = null;
let focusPlaces = false; // 상세의 '학교·직장 저장하기'로 왔을 때 지도 카드로 이동

function isContractRoute() {
  if (location.hash.startsWith('#/contract')) return true;
  // 저장 링크(?plan=코드)로 들어오면 계약 준비 화면부터 보여 준다
  return (!location.hash || location.hash === '#') && new URLSearchParams(location.search).has('plan');
}

function setTab(name) {
  for (const a of document.querySelectorAll('.main-tabs a')) {
    if (a.dataset.tab === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

function route() {
  if (isContractRoute()) {
    const fromOther = document.body.dataset.view !== 'contract';
    currentId = null;
    setTab('contract');
    document.body.dataset.view = 'contract';
    $('#list-view').hidden = true;
    $('#detail-view').hidden = true;
    $('#contract-view').hidden = false;
    document.title = '계약 준비 · 집키미';
    renderContractHome();
    if (fromOther) {
      window.scrollTo(0, 0);
      $('#contract-title').focus();
    }
    return;
  }
  setTab('compare');
  $('#contract-view').hidden = true;
  if (!state.checklist) return;
  const m = location.hash.match(/^#\/listing\/(.+)$/);
  const prevId = currentId;
  if (m) {
    const id = decodeURIComponent(m[1]);
    const listing = findListing(id);
    if (listing) {
      currentId = id;
      document.body.dataset.view = 'detail';
      $('#list-view').hidden = true;
      $('#detail-view').hidden = false;
      renderDetail(listing);
      document.title = `${listing.name} · 집키미`;
      window.scrollTo(0, 0);
      $('#detail-title').focus();
      return;
    }
    setAppStatus(`<div class="notice notice-warn"><p>찾는 매물이 없어요. 삭제되었거나 다른 브라우저에서 만든 링크일 수 있어요. 아래 목록에서 다시 골라 주세요.</p></div>`);
  }
  currentId = null;
  document.body.dataset.view = 'list';
  $('#detail-view').hidden = true;
  $('#list-view').hidden = false;
  // 매물이 있으면 비교 카드가 먼저 보이도록 추가 폼을 접어 둔다.
  $('#add-card').open = state.listings.length === 0;
  document.title = '매물 비교 · 집키미';
  renderListView();
  if (focusPlaces) {
    focusPlaces = false;
    $('#map-card').scrollIntoView({ block: 'start' });
    $('#p-name').focus({ preventScroll: true });
  } else if (prevId) {
    const link = document.querySelector(`#compare-body a[data-id="${CSS.escape(prevId)}"]`);
    if (link) link.focus();
  }
}

function setAppStatus(html) {
  $('#app-status').innerHTML = html;
}

/* ---------- 이벤트 ---------- */

function bindEvents() {
  window.addEventListener('hashchange', () => {
    setAppStatus('');
    route();
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-demo]')) loadDemoListing();
  });

  $('#home-link').addEventListener('click', (e) => {
    e.preventDefault();
    location.hash = '#/';
  });

  $('#add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (state.listings.length >= MAX_LISTINGS) {
      showFormErrors(form, 'f', {});
      const box = $('#add-form-error');
      box.textContent = `매물은 최대 ${MAX_LISTINGS}개까지 저장할 수 있어요. 후보에서 빠진 매물을 삭제한 뒤 추가해 주세요.`;
      box.hidden = false;
      return;
    }
    const { values, errors } = validateForm(form, null);
    const addr = parseAddr(form.elements.addr.value);
    if (addr.error) errors.addr = addr.error;
    showFormErrors(form, 'f', errors);
    if (Object.keys(errors).length) return;
    const now = Date.now();
    const listing = {
      id: newId(), ...values, place: '', school: null, station: null, addr: addr.value, lat: null, lng: null, precise: false,
      photos: [], answers: {}, createdAt: now, updatedAt: now,
    };
    state.listings.push(listing);
    save();
    form.reset();
    location.hash = `#/listing/${encodeURIComponent(listing.id)}`;
    if (addr.value) locateByAddress(listing, addr.value, true);
  });

  $('#compare-body').addEventListener('click', (e) => {
    const del = e.target.closest('[data-delete]');
    if (del) {
      const listing = findListing(del.dataset.delete);
      if (listing) deleteListing(listing);
      return;
    }
    const btn = e.target.closest('[data-prepare]');
    if (!btn) return;
    const listing = findListing(btn.dataset.prepare);
    if (!listing) return;
    if (readChosen() === listing.id) location.hash = '#/contract';
    else prepareContract(listing);
  });

  $('#prepare-btn').addEventListener('click', () => {
    const listing = findListing(currentId);
    if (!listing) return;
    if (readChosen() === listing.id) location.hash = '#/contract';
    else prepareContract(listing);
  });

  $('#sort-select').addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderListView();
  });

  $('#back-btn').addEventListener('click', () => {
    location.hash = '#/';
  });

  $('#edit-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const listing = findListing(currentId);
    if (!listing) return;
    const form = e.currentTarget;
    const { values, errors } = validateDetail(form, listing.id);
    showFormErrors(form, 'e', errors);
    if (Object.keys(errors).length) return;
    Object.assign(listing, values, { updatedAt: Date.now() });
    const ok = save();
    $('#detail-title').textContent = listing.name;
    document.title = `${listing.name} · 집키미`;
    flashNotice($('#edit-form-error'), ok, '기본 정보·위치를 저장했어요.');
    updateDetailScore(listing);
  });

  $('#delete-btn').addEventListener('click', () => {
    const listing = findListing(currentId);
    if (listing) deleteListing(listing);
  });

  $('#checklist-body').addEventListener('change', (e) => {
    const input = e.target;
    if (input.type !== 'radio') return;
    const listing = findListing(currentId);
    if (!listing) return;
    const itemId = input.dataset.item;
    if (input.value) listing.answers[itemId] = input.value;
    else delete listing.answers[itemId];
    listing.updatedAt = Date.now();
    const ok = save();
    updateDetailScore(listing);
    showToast(ok ? '✓ 저장했어요' : SAVE_FAILED, ok);
  });

  // 사진
  $('#photo-input').addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    const listing = findListing(currentId);
    if (listing && files.length) addPhotos(listing, files);
  });
  $('#photo-grid').addEventListener('click', (e) => {
    const listing = findListing(currentId);
    if (!listing) return;
    const del = e.target.closest('[data-del-photo]');
    if (del) { removePhoto(listing, del.dataset.delPhoto); return; }
    const open = e.target.closest('[data-open-photo]');
    if (open) openPhoto(open.dataset.openPhoto);
  });
  $('#photo-viewer').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close(); // 사진 바깥을 누르면 닫기
  });

  // 지도: 상세 화면 핀
  $('#pin-clear').addEventListener('click', () => {
    const listing = findListing(currentId);
    if (!listing) return;
    listing.lat = null;
    listing.lng = null;
    listing.addr = '';
    listing.precise = false;
    listing.updatedAt = Date.now();
    const ok = save();
    $('#a-addr').value = '';
    renderPin(listing, false);
    showToast(ok ? '✓ 위치를 지웠어요' : SAVE_FAILED, ok);
  });
  $('#addr-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const listing = findListing(currentId);
    if (!listing) return;
    const r = parseAddr($('#a-addr').value);
    if (!r.value && !r.error) r.error = '도로명 주소를 적어 주세요(예: 서울 동대문구 휘경로 20).';
    setAddrError(r.error || '');
    if (r.error) { $('#a-addr').focus(); return; }
    locateByAddress(listing, r.value);
  });
  $('#addr-results').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-addr-result]');
    const listing = findListing(currentId);
    const r = btn && addrResults[Number(btn.dataset.addrResult)];
    if (r && listing) applyLocation(listing, parseAddr($('#a-addr').value).value || listing.addr, r);
  });
  document.querySelector('[data-goto-places]').addEventListener('click', (e) => {
    e.preventDefault();
    focusPlaces = true;
    location.hash = '#/';
  });

  // 지도: 기준 장소
  $('#place-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runPlaceSearch();
  });
  $('#place-results').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-result]');
    if (!btn) return;
    const r = searchResults[Number(btn.dataset.result)];
    if (r) addPlace($('#p-name').value.trim() || r.name, r.lat, r.lng);
  });
  $('#places-list').addEventListener('click', (e) => {
    const base = e.target.closest('[data-base-place]');
    if (base) {
      const p = state.places.find((x) => x.id === base.dataset.basePlace);
      if (!p) return;
      state.places = [p, ...state.places.filter((x) => x.id !== p.id)];
      savePlaces();
      state.sort = 'place';
      $('#sort-select').value = 'place';
      renderListView();
      $('#places-list .base-badge')?.parentElement.querySelector('.chip-del').focus();
      showToast(`✓ ‘${p.name}’ 기준으로 가까운 순 정렬했어요`);
      return;
    }
    const btn = e.target.closest('[data-del-place]');
    if (!btn) return;
    const p = state.places.find((x) => x.id === btn.dataset.delPlace);
    if (!p || !confirm(`‘${p.name}’ 기준 장소를 지울까요?`)) return;
    state.places = state.places.filter((x) => x.id !== p.id);
    savePlaces();
    $('#place-results').innerHTML = '';
    renderListView();
    showToast('✓ 기준 장소를 지웠어요');
  });
}

/* ---------- 시작 ---------- */

function showCorruptData(saved) {
  setAppStatus(`
    <div class="notice notice-error" role="alert">
      <p><strong>저장된 기록을 읽을 수 없어요.</strong> 저장 데이터가 손상되었거나 다른 형식이에요(${esc(saved.reason)}).</p>
      <p>원본을 파일로 내려받아 보관한 뒤, 기록을 비우고 새로 시작할 수 있어요.</p>
      <div class="btn-row">
        <button type="button" class="btn" id="raw-download">원본 내려받기</button>
        <button type="button" class="btn btn-danger" id="raw-reset">기록 비우고 새로 시작</button>
      </div>
    </div>`);
  $('#raw-download').addEventListener('click', () => downloadText(`zipkimi-damaged-${today()}.txt`, saved.raw));
  $('#raw-reset').addEventListener('click', () => {
    if (!confirm('저장된 기록을 모두 비울까요? 되돌릴 수 없어요.')) return;
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch { /* 저장소를 못 쓰면 비울 것도 없다 */ }
    init();
  });
}

async function init() {
  $('#list-view').hidden = true;
  $('#detail-view').hidden = true;
  route();
  $('#main').setAttribute('aria-busy', 'true');
  setAppStatus('<div class="loading"><span class="spinner" aria-hidden="true"></span>체크리스트를 불러오는 중…</div>');

  state.storageOK = storageAvailable();
  if (!state.storageOK) {
    showStorageWarning('이 브라우저에서는 저장 기능을 쓸 수 없어요(사생활 보호 모드이거나 저장이 차단됨). 입력은 되지만 창을 닫으면 사라져요. 일반 창에서 열거나 브라우저 설정에서 사이트 데이터 저장을 허용해 주세요.');
  }

  try {
    state.checklist = await fetchChecklist();
  } catch (e) {
    $('#main').removeAttribute('aria-busy');
    setAppStatus(`
      <div class="notice notice-error" role="alert">
        <p><strong>체크리스트를 불러오지 못했어요.</strong> ${esc(e.message)}</p>
        <p>인터넷 연결을 확인한 뒤 다시 시도해 주세요. 계속 안 되면 잠시 후 새로고침해 주세요. 저장해 둔 매물 기록은 지워지지 않았어요.</p>
        <button type="button" class="btn btn-primary" id="retry-btn">다시 시도</button>
      </div>`);
    $('#data-info').textContent = '체크리스트 정보를 불러오지 못했어요.';
    $('#retry-btn').addEventListener('click', () => {
      // 데모 실패 모드에서는 다시 시도 시 정상 경로로 돌아간다.
      if (new URLSearchParams(location.search).get('demo') === 'error') {
        history.replaceState(null, '', location.pathname + location.hash);
      }
      init();
    });
    $('#retry-btn').focus();
    return;
  }

  $('#main').removeAttribute('aria-busy');
  const c = state.checklist;
  const counts = c.tiers.map((t) => `${t.name.replace(/^\d단계 /, '')} ${t.items.length}`).join(' · ');
  $('#data-info').textContent = `체크리스트 v${c.version} · 항목 ${allItems().length}개(${counts}) · 갱신일 ${c.updated} · 항목 출처는 README 참고`;

  const saved = readSaved();
  if (!saved.ok) {
    showCorruptData(saved);
    return;
  }
  state.listings = saved.listings;
  state.places = readPlaces();
  state.loaded = true;
  setAppStatus('');
  route();
}

bindEvents();
init();
