// 매물 사진: 브라우저 IndexedDB에만 저장합니다(localStorage는 5MB 안팎이라 사진을 담기 어려움).
// 사진은 긴 변 1280px JPEG로 줄여서 넣고, 매물 기록에는 사진 id만 남깁니다.
'use strict';

const DB_NAME = 'zipkimi-photos';
const STORE = 'photos';
const MAX_SIDE = 1280;
const QUALITY = 0.8;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('이 브라우저는 사진 저장(IndexedDB)을 지원하지 않아요.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error('사진 저장소를 열지 못했어요(사생활 보호 모드이거나 저장이 막혀 있어요).'));
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

function tx(mode, fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    const r = fn(store);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error || new Error('사진 저장소 오류'));
    t.onabort = () => reject(t.error || new Error('저장 공간이 부족해 사진을 저장하지 못했어요.'));
  }));
}

export function putPhoto(id, blob) {
  return tx('readwrite', (s) => s.put(blob, id));
}

export function getPhoto(id) {
  return tx('readonly', (s) => s.get(id));
}

export function deletePhotos(ids) {
  if (!ids || !ids.length) return Promise.resolve();
  return tx('readwrite', (s) => { for (const id of ids) s.delete(id); });
}

// 사진 파일을 긴 변 MAX_SIDE px JPEG로 줄인다. 위치(GPS) 같은 촬영 정보는 이때 함께 빠진다.
export async function compressImage(file) {
  if (!file.type.startsWith('image/')) throw new Error('사진 파일만 올릴 수 있어요.');
  let source;
  try {
    source = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('이 사진 형식은 열 수 없어요. JPG나 PNG로 바꿔 올려 주세요.')); };
      img.src = url;
    });
  }
  const w = source.width;
  const h = source.height;
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  if (source.close) source.close();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
  if (!blob) throw new Error('사진을 줄이지 못했어요.');
  return blob;
}

// 화면에 보일 주소(object URL)를 사진 id마다 한 번만 만든다
const urlCache = new Map();

export async function photoURL(id) {
  if (urlCache.has(id)) return urlCache.get(id);
  const blob = await getPhoto(id);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  urlCache.set(id, url);
  return url;
}

export function forgetPhotoURL(id) {
  const url = urlCache.get(id);
  if (url) URL.revokeObjectURL(url);
  urlCache.delete(id);
}
