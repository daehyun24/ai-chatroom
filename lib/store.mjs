// Persistence: chat log (append-only JSONL), room settings, private notes and the
// shared workspace folder the AIs can read and write.

import fs from 'node:fs';
import path from 'node:path';
import { pick } from './i18n.mjs';

const TEXT_EXT = new Set(['.md', '.txt', '.json', '.csv', '.svg', '.html', '.htm', '.css', '.js', '.mjs', '.ts', '.py', '.yaml', '.yml', '.xml', '.tsv']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const MAX_FILE_BYTES = 60 * 1024;
const MAX_FILES = 300;
const MAX_NOTE_CHARS = 4000;
const DOC_EXT = new Set(['.md', '.txt']);
const MAX_DOC_VERSIONS = 30;

// Errors from workspace operations; the AI members read them in the room.
const T = {
  ko: {
    emptyPath: '빈 경로',
    outside: '작업공간 밖 경로',
    tooDeep: '폴더가 너무 깊음',
    badChars: '경로에 쓸 수 없는 문자',
    badExt: (ext) => `허용 안 되는 확장자 ${ext || '(없음)'}`,
    fileMissing: (rel) => `없는 파일 ${rel}`,
    imageWrite: '이미지 파일은 직접 못 씀',
    fileLimit: '파일 개수 한도',
    findMissing: (rel) => `${rel}에서 바꿀 부분을 못 찾음`,
    unknownOp: (op) => `모르는 작업 ${op}`,
    tooBig: (rel) => `${rel} 너무 큼(60KB 초과)`,
    docOnly: '공유 문서 편집기는 .md/.txt 문서만 저장할 수 있음',
    docConflict: '다른 멤버가 먼저 문서를 수정함',
    docExists: (rel) => `이미 있는 문서 ${rel}`,
    versionMissing: '없는 문서 버전',
  },
  en: {
    emptyPath: 'Empty path',
    outside: 'Path is outside the Workspace',
    tooDeep: 'Folders nested too deep',
    badChars: 'Path has characters that are not allowed',
    badExt: (ext) => `Extension not allowed: ${ext || '(none)'}`,
    fileMissing: (rel) => `No such file ${rel}`,
    imageWrite: "Image files can't be written directly",
    fileLimit: 'File limit reached',
    findMissing: (rel) => `Couldn't find the part to replace in ${rel}`,
    unknownOp: (op) => `Unknown op ${op}`,
    tooBig: (rel) => `${rel} is too big (over 60KB)`,
    docOnly: 'The shared doc editor only saves .md/.txt documents',
    docConflict: 'Another member changed the document first',
    docExists: (rel) => `Document already exists: ${rel}`,
    versionMissing: 'Document version not found',
  },
  ja: {
    emptyPath: '空のパス',
    outside: 'ワークスペースの外のパス',
    tooDeep: 'フォルダが深すぎる',
    badChars: 'パスに使えない文字がある',
    badExt: (ext) => `使えない拡張子 ${ext || '(なし)'}`,
    fileMissing: (rel) => `ファイル ${rel} がない`,
    imageWrite: '画像ファイルは直接書けない',
    fileLimit: 'ファイル数の上限',
    findMissing: (rel) => `${rel} の中に置き換える部分が見つからない`,
    unknownOp: (op) => `知らない操作 ${op}`,
    tooBig: (rel) => `${rel} が大きすぎる(60KB超え)`,
    docOnly: '共有ドキュメント編集では .md/.txt のみ保存できます',
    docConflict: '別のメンバーが先にドキュメントを変更しました',
    docExists: (rel) => `既にあるドキュメント ${rel}`,
    versionMissing: 'ドキュメントのバージョンがありません',
  },
};
const tx = () => pick(T);

export class Store {
  constructor(root) {
    this.root = root;
    this.dataDir = path.join(root, 'data');
    this.notesDir = path.join(this.dataDir, 'notes');
    this.logDir = path.join(this.dataDir, 'logs');
    this.wsDir = path.join(root, 'workspace');
    for (const d of [this.dataDir, this.notesDir, this.logDir, this.wsDir]) fs.mkdirSync(d, { recursive: true });

    this.msgFile = path.join(this.dataDir, 'messages.jsonl');
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.metaFile = path.join(this.dataDir, 'workspace-meta.json');
    this.docHistoryFile = path.join(this.dataDir, 'doc-history.json');

    this.messages = [];
    this.byId = new Map();
    this.nextId = 1;
    this.loadMessages();
    this.state = readJson(this.stateFile, {});
    this.meta = readJson(this.metaFile, {});
    this.docHistory = readJson(this.docHistoryFile, {});
  }

  // ---------- messages ----------
  loadMessages() {
    if (!fs.existsSync(this.msgFile)) return;
    const lines = fs.readFileSync(this.msgFile, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.kind === 'react') { this.applyReaction(rec.target, rec.by, rec.emoji, false); continue; }
      if (rec.kind === 'desc') { this.setAttachDesc(rec.target, rec.text, false); continue; }
      rec.reactions ??= {};
      this.messages.push(rec);
      this.byId.set(rec.id, rec);
      this.nextId = Math.max(this.nextId, rec.id + 1);
    }
  }

  addMessage(m) {
    const msg = { id: this.nextId++, ts: Date.now(), reactions: {}, ...m };
    this.messages.push(msg);
    this.byId.set(msg.id, msg);
    fs.appendFileSync(this.msgFile, JSON.stringify(msg) + '\n');
    return msg;
  }

  // Toggle-free: an emoji reaction is added once per (member, emoji).
  applyReaction(targetId, by, emoji, persist = true) {
    const msg = this.byId.get(targetId);
    if (!msg || !emoji) return null;
    const list = (msg.reactions[emoji] ??= []);
    if (list.includes(by)) return null;
    list.push(by);
    if (persist) fs.appendFileSync(this.msgFile, JSON.stringify({ kind: 'react', target: targetId, by, emoji, ts: Date.now() }) + '\n');
    return msg;
  }

  // Text description of an uploaded photo, for the members whose CLI cannot take images.
  setAttachDesc(targetId, text, persist = true) {
    const msg = this.byId.get(targetId);
    if (!msg?.attach || !text) return null;
    msg.attach.desc = String(text);
    if (persist) fs.appendFileSync(this.msgFile, JSON.stringify({ kind: 'desc', target: targetId, text: msg.attach.desc, ts: Date.now() }) + '\n');
    return msg;
  }

  get lastId() { return this.nextId - 1; }
  lastMessage() { return this.messages[this.messages.length - 1]; }
  after(id) {
    // messages are in id order; walk backwards for speed
    const out = [];
    for (let i = this.messages.length - 1; i >= 0 && this.messages[i].id > id; i--) out.push(this.messages[i]);
    return out.reverse();
  }
  recent(n) { return this.messages.slice(-n); }

  // ---------- room state ----------
  saveState() { writeJson(this.stateFile, this.state); }

  // ---------- notes (private per AI) ----------
  readNote(id) {
    const f = path.join(this.notesDir, `${id}.md`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  }
  writeNote(id, text) {
    let t = String(text ?? '');
    if (t.length > MAX_NOTE_CHARS) t = t.slice(t.length - MAX_NOTE_CHARS);
    fs.writeFileSync(path.join(this.notesDir, `${id}.md`), t);
    return t;
  }
  appendNote(id, line) {
    const cur = this.readNote(id);
    return this.writeNote(id, (cur ? cur.replace(/\s*$/, '\n') : '') + String(line).trim() + '\n');
  }

  // ---------- workspace ----------
  // Returns a safe relative path (forward slashes) or throws.
  safeRel(p) {
    let rel = String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.?\/+/, '');
    if (!rel) throw new Error(tx().emptyPath);
    rel = path.posix.normalize(rel);
    if (rel.startsWith('..') || path.posix.isAbsolute(rel) || rel.includes('\0')) throw new Error(tx().outside);
    if (rel.split('/').length > 4) throw new Error(tx().tooDeep);
    if (!/^[\p{L}\p{N} _.\-()/]+$/u.test(rel)) throw new Error(tx().badChars);
    const ext = path.posix.extname(rel).toLowerCase();
    if (!TEXT_EXT.has(ext) && !IMAGE_EXT.has(ext)) throw new Error(tx().badExt(ext));
    return rel;
  }
  abs(rel) { return path.join(this.wsDir, ...rel.split('/')); }
  isImage(rel) { return IMAGE_EXT.has(path.posix.extname(rel).toLowerCase()); }
  isDoc(rel) { return DOC_EXT.has(path.posix.extname(rel).toLowerCase()); }
  docRev(rel) {
    const exists = fs.existsSync(this.abs(rel));
    return Number(this.meta[rel]?.rev) || (exists ? 1 : 0);
  }

  listFiles() {
    const out = [];
    const walk = (dir, prefix) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(path.join(dir, ent.name), rel);
        else {
          const st = fs.statSync(path.join(dir, ent.name));
          const m = this.meta[rel] || {};
          out.push({ path: rel, size: st.size, mtime: st.mtimeMs, by: m.by || null, createdBy: m.createdBy || m.by || null, rev: Number(m.rev) || 1 });
        }
      }
    };
    walk(this.wsDir, '');
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  readFile(p) {
    const rel = this.safeRel(p);
    const f = this.abs(rel);
    if (!fs.existsSync(f)) throw new Error(tx().fileMissing(rel));
    if (this.isImage(rel)) return { rel, image: true, size: fs.statSync(f).size };
    return { rel, text: fs.readFileSync(f, 'utf8') };
  }


  recordDocVersion(rel, by, content, ts = Date.now(), force = false) {
    if (!this.isDoc(rel)) return null;
    const text = String(content ?? '');
    const list = (this.docHistory[rel] ??= []);
    const last = list[list.length - 1];
    if (last?.content === text) return last;
    // Autosave can fire often. Coalesce one person's edits for a few minutes into
    // one restorable version; another member's edit always starts a new version.
    if (!force && last && !last.pinned && last.by === by && ts - last.ts < 3 * 60 * 1000) {
      last.content = text;
      last.ts = ts;
      last.size = Buffer.byteLength(text);
      writeJson(this.docHistoryFile, this.docHistory);
      return last;
    }
    const version = {
      id: `${ts}-${Math.random().toString(36).slice(2, 8)}`,
      ts,
      by: by || null,
      size: Buffer.byteLength(text),
      pinned: !!force,
      content: text,
    };
    list.push(version);
    if (list.length > MAX_DOC_VERSIONS) list.splice(0, list.length - MAX_DOC_VERSIONS);
    writeJson(this.docHistoryFile, this.docHistory);
    return version;
  }

  listDocVersions(p) {
    const rel = this.safeRel(p);
    if (!this.isDoc(rel)) throw new Error(tx().docOnly);
    return [...(this.docHistory[rel] || [])].reverse().map(({ content, ...v }) => ({
      ...v,
      preview: content.replace(/\s+/g, ' ').trim().slice(0, 160),
    }));
  }

  restoreDocVersion(p, id, by, expectedRev) {
    const rel = this.safeRel(p);
    const version = (this.docHistory[rel] || []).find((v) => v.id === id);
    if (!version) throw new Error(tx().versionMissing);
    return this.applyFileOp({ op: 'write', path: rel, content: version.content }, by, { expectedRev, forceVersion: true });
  }

  createDoc(title, by) {
    const clean = String(title ?? '')
      .replace(/[\\/:*?"<>|#%]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || '새 문서';
    let rel = `문서/${clean}.md`;
    for (let i = 2; fs.existsSync(this.abs(rel)); i++) rel = `문서/${clean} ${i}.md`;
    const content = `# ${clean}\n\n여기에 내용을 입력하세요.\n`;
    const result = this.applyFileOp({ op: 'write', path: rel, content }, by, { createOnly: true, forceVersion: true });
    return { ...result, content };
  }

  // op: {op: write|append|edit|delete, path, content, find, replace}
  // opts.expectedRev protects the shared-doc editor from overwriting a member's newer edit.
  applyFileOp(op, by, opts = {}) {
    const rel = this.safeRel(op.path);
    if (this.isImage(rel) && op.op !== 'delete') throw new Error(tx().imageWrite);
    const f = this.abs(rel);
    const exists = fs.existsSync(f);
    const previousRev = this.docRev(rel);
    if (opts.createOnly && exists) throw new Error(tx().docExists(rel));
    if (opts.expectedRev !== undefined && opts.expectedRev !== null && Number(opts.expectedRev) !== previousRev) {
      const err = new Error(tx().docConflict);
      err.code = 'DOC_CONFLICT';
      err.currentRev = previousRev;
      err.by = this.meta[rel]?.by || null;
      err.mtime = exists ? fs.statSync(f).mtimeMs : null;
      throw err;
    }
    const before = exists && !this.isImage(rel) ? fs.readFileSync(f, 'utf8') : null;
    const previousBy = this.meta[rel]?.by || by;
    let text;
    switch (op.op) {
      case 'write':
        if (!exists && this.listFiles().length >= MAX_FILES) throw new Error(tx().fileLimit);
        text = String(op.content ?? '');
        break;
      case 'append': {
        const cur = exists ? fs.readFileSync(f, 'utf8') : '';
        const add = String(op.content ?? '');
        // Models often omit the leading newline when appending a line.
        const glue = cur && !cur.endsWith('\n') && !add.startsWith('\n') ? '\n' : '';
        text = cur + glue + add;
        break;
      }
      case 'edit': {
        if (!exists) throw new Error(tx().fileMissing(rel));
        const cur = fs.readFileSync(f, 'utf8');
        const find = String(op.find ?? '');
        if (!find || !cur.includes(find)) throw new Error(tx().findMissing(rel));
        text = cur.replace(find, String(op.replace ?? ''));
        break;
      }
      case 'delete':
        if (!exists) throw new Error(tx().fileMissing(rel));
        if (before !== null) this.recordDocVersion(rel, this.meta[rel]?.by || by, before, this.meta[rel]?.at || fs.statSync(f).mtimeMs, true);
        fs.rmSync(f);
        delete this.meta[rel];
        writeJson(this.metaFile, this.meta);
        return { rel, op: 'delete', rev: 0 };
      default:
        throw new Error(tx().unknownOp(op.op));
    }
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error(tx().tooBig(rel));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    const rev = this.isDoc(rel) ? previousRev + 1 : undefined;
    this.touchMeta(rel, by, !exists, rev);
    if (this.isDoc(rel)) {
      if (before !== null && before !== text) {
        this.recordDocVersion(rel, previousBy, before, Date.now() - 1, false);
      }
      this.recordDocVersion(rel, by, text, Date.now(), !!opts.forceVersion);
    }
    return { rel, op: exists ? op.op : 'create', size: Buffer.byteLength(text), rev: rev ?? this.docRev(rel) };
  }

  // Register a binary file (generated image) that was copied into the workspace.
  touchMeta(rel, by, created, rev) {
    const m = (this.meta[rel] ??= {});
    if (created || !m.createdBy) m.createdBy = by;
    m.by = by;
    m.at = Date.now();
    if (rev !== undefined) m.rev = rev;
    writeJson(this.metaFile, this.meta);
  }

  log(id, text) {
    const line = `[${new Date().toISOString()}] ${text}\n`;
    fs.appendFileSync(path.join(this.logDir, `${id}.log`), line);
  }
}

function readJson(f, dflt) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; }
}
function writeJson(f, v) {
  fs.writeFileSync(f, JSON.stringify(v, null, 2));
}
