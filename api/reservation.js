// Vercel Serverless Function: 공간 예약 생성/삭제 (무료 Hobby, Firebase Functions 대신)
// POST /api/reservation  { action: 'create'|'delete'|'migrate', ... }
// 환경변수: FIREBASE_SERVICE_ACCOUNT_JSON (Sensitive)
const crypto = require('node:crypto');
const admin = require('firebase-admin');

const PW_ITER = 120000, PW_LEN = 32, PW_DIGEST = 'sha256';
const MAX_FAILS = 5, LOCK_MS = 5 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function app() {
  if (!admin.apps.length) {
    const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}');
    // 브라우저가 구독하는 Firestore와 같은 프로젝트에 예약을 기록한다.
    admin.initializeApp({
      credential: admin.credential.cert(sa),
      projectId: process.env.VITE_FIREBASE_PROJECT_ID || sa.project_id || sa.projectId,
    });
  }
  return admin;
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const hashPw = (pw, salt) => crypto.pbkdf2Sync(String(pw), salt, PW_ITER, PW_LEN, PW_DIGEST).toString('hex');
function makePw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { passwordHash: hashPw(pw, salt), passwordSalt: salt, passwordHashVersion: 1 };
}
function checkPw(pw, data) {
  if (data.passwordHash && data.passwordSalt) {
    const a = Buffer.from(hashPw(pw, data.passwordSalt), 'hex');
    const b = Buffer.from(String(data.passwordHash), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (data.password) return String(data.password) === String(pw);
  return false;
}
function assertPassword(pw) {
  const s = String(pw || '');
  if (s.length < 4 || s.length > 64) throw new HttpError(400, '비밀번호는 4~64자로 입력해주세요.');
}
function publicReservation(id, data) {
  return {
    id,
    date: data.date || '',
    space: data.space || '',
    grade: data.grade || '',
    classNum: data.classNum || '',
    period: data.period || '',
    createdAt: data.createdAt || '',
  };
}

async function migratePlaintext(db) {
  const snap = await db.collection('reservations').get();
  let n = 0;
  for (const d of snap.docs) {
    const data = d.data() || {};
    const upd = {};
    if (data.password && !data.passwordHash) Object.assign(upd, makePw(String(data.password)));
    if (data.password) upd.password = admin.firestore.FieldValue.delete();
    if (Object.keys(upd).length) {
      await d.ref.update(upd);
      n++;
    }
  }
  return n;
}

function periodBounds(period){
    const intervals={'09:00':[540,580],'09:50':[590,630],'10:40':[640,680],'11:20':[680,730],
        '11:30':[690,730],'12:10':[730,period.startsWith('점심')?780:770],
        '13:00':[780,820],'13:50':[830,870]};
    return intervals[String(period).match(/\d{2}:\d{2}/)?.[0]] || null;
}
function periodsOverlap(a,b){
    const x=periodBounds(a),y=periodBounds(b);
    return a===b||Boolean(x&&y&&x[0]<y[1]&&y[0]<x[1]);
}
const actions = {
  async create(a, db, body) {
    const date = String(body.date || '').trim();
    const space = String(body.space || '').trim();
    const grade = String(body.grade || '').trim();
    const classNum = String(body.classNum || '').trim();
    const period = String(body.period || '').trim();
    const password = String(body.password || '');
    if (!date || !space || !grade || !period) throw new HttpError(400, '모든 항목을 입력해주세요.');
    if (!DATE_RE.test(date)) throw new HttpError(400, '날짜 형식이 올바르지 않습니다.');
    if (space.length > 40 || grade.length > 20 || classNum.length > 20 || period.length > 40) {
      throw new HttpError(400, '입력값이 너무 깁니다.');
    }
    assertPassword(password);
    if(!periodBounds(period)&&period!=='방과후')throw new HttpError(400,'예약할 시간을 다시 골라 주세요.');
    const slotId = crypto.createHash('sha256').update(JSON.stringify([date, space, period])).digest('hex');
    const ref = db.collection('reservations').doc(slotId);
    const record = { date, space, grade, classNum, period, createdAt: new Date().toISOString() };
    const guard=db.collection('reservation_locks').doc('day-'+date);
    await db.runTransaction(async tx=>{
      await tx.get(guard);
      const day=await tx.get(db.collection('reservations').where('date','==',date));
      const conflict=day.docs.some(doc=>{
        const r=doc.data();
        return periodsOverlap(r.period,period) && (r.space===space || (classNum && r.grade===grade && r.classNum===classNum));
      });
      if(conflict)throw new HttpError(409,'시간이 겹치는 예약이 있습니다. 다른 시간을 골라 주세요.');
      tx.create(ref,record);
      tx.create(db.collection('reservation_locks').doc(ref.id),makePw(password));
      tx.set(guard,{changedAt:Date.now()});
    });
    return { ok: true, reservation: publicReservation(ref.id, record) };
  },

  async delete(a, db, body) {
    const id = String(body.id || body.reservationId || '');
    const password = String(body.password || '');
    if (!id || id.includes('/') || id.startsWith('fixed-musical-')) throw new HttpError(400, '예약 정보가 없습니다.');
    assertPassword(password);
    const ref = db.collection('reservations').doc(id);
    const lockRef = db.collection('reservation_locks').doc(id);
    const failure = await db.runTransaction(async tx => {
      const [doc, lock] = await tx.getAll(ref, lockRef);
      if (!doc.exists) throw new HttpError(404, '이미 취소된 예약입니다.');
      const now = Date.now();
      const state = lock.data() || {};
      if (state.lockedUntil > now) {
        throw new HttpError(429, `비밀번호를 여러 번 틀렸어요. ${Math.ceil((state.lockedUntil - now) / 60000)}분 뒤에 다시 해 보세요.`);
      }
      // 이전 버전에서 등록한 예약은 기존 문서의 검증값을 사용한다.
      if (!checkPw(password, state.passwordHash ? state : doc.data())) {
        const fails = (state.lockedUntil ? 0 : (state.fails || 0)) + 1;
        const locked = fails >= MAX_FAILS;
        tx.set(lockRef, locked ? { fails: 0, lockedUntil: now + LOCK_MS } : { fails, lockedUntil: 0 }, { merge: true });
        // 실패 횟수가 반영된 뒤에만 클라이언트로 오류를 보낸다.
        return locked
          ? new HttpError(429, '비밀번호를 5번 틀려서 5분 동안 잠겼어요.')
          : new HttpError(401, `비밀번호가 일치하지 않습니다. (${fails}/${MAX_FAILS})`);
      }
      tx.delete(ref);
      tx.delete(lockRef);
    });
    if (failure) throw failure;
    return { ok: true };
  },

  async migrate(a, db) {
    const migrated = await migratePlaintext(db);
    return { ok: true, migrated };
  },
};

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 허용됩니다.' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const fn = Object.hasOwn(actions, body.action) && actions[body.action];
    if (!fn) throw new HttpError(400, '알 수 없는 요청입니다.');
    const a = app();
    return res.status(200).json(await fn(a, a.firestore(), body, req));
  } catch (e) {
    if (!(e instanceof HttpError)) console.error('reservation error:', e.code || e.name);
    return res.status(e.status || 500).json({ error: e instanceof HttpError ? e.message : '서버 오류가 발생했습니다.' });
  }
}
