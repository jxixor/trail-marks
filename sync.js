// Shared trips: Google sign-in and live sync through Firebase.
// Everything is saved on the phone first; this layer copies your marks and route to the shared trip
// and brings back everyone else's. It is safe for it to be unavailable (no signal, signed out).
//
// Cloud layout:  trips/{tripId}                 name, ownerId, ownerName, memberIds[], members{uid:{name}}, closed
//                trips/{tripId}/marks/{markId}  one mark, with uid + by (author name)
//                trips/{tripId}/routes/{uid_i}  a piece of one person's route: pts = flat [t, lat, lon, alt, ...]
//                trips/{tripId}/chat/{msgId}    one chat message: uid, by, text, t
var Sync = (function () {
  'use strict';
  var CONFIG = {
    apiKey: 'AIzaSyBbKG77sb9SK9_0GG_QcpMYBRdOLEppE5E',
    authDomain: 'trail-marks.firebaseapp.com',
    projectId: 'trail-marks',
    storageBucket: 'trail-marks.firebasestorage.app',
    messagingSenderId: '396036949529',
    appId: '1:396036949529:web:aba5d60d120bb4732d0c88'
  };
  var CHUNK = 400;                 // route points per cloud document
  var ROUTE_EVERY_MS = 60000;      // the unfinished route piece is re-sent at most this often

  var S = { ready: false, user: null, error: '', pending: 0, fromCache: true,
    others: { marks: [], routes: [] }, members: [], invited: [], photos: [], appOwner: false,
    device: { state: 'unknown', label: '', at: 0 }, chat: [], chatOff: false };   // state: 'unknown' | 'ok' (this device records the route) | 'other' (another device of the account does)
  var db = null, auth = null, cb = function () {}, trip = null, getOwn = null;
  var unsub = [], pushTimer = 0, lastRoutePush = 0, cloudMine = {}, markPending = 0, routePending = 0;

  function explain(e) {
    var code = (e && e.code) || '';
    if (/popup-closed|cancelled-popup|user-cancelled/.test(code)) return 'Sign-in was cancelled.';
    if (/network-request-failed|unavailable/.test(code)) return 'No connection. Try again when you have signal.';
    if (/unauthorized-domain/.test(code)) return 'This web address is not allowed to sign in yet. In Firebase: Authentication → Settings → Authorized domains → add ' + location.hostname + '.';
    if (/configuration-not-found/.test(code)) return 'Sign-in is not set up in Firebase yet. In the Firebase console: Authentication → Get started → Google → Enable.';
    if (/operation-not-allowed/.test(code)) return 'Google sign-in is not turned on yet. In Firebase: Authentication → Sign-in method → Google → Enable.';
    if (/permission-denied/.test(code)) return 'The shared trip refused this. The trip may be closed, or the Firebase rules are not published yet.';
    if (/not-found/.test(code)) return 'That trip no longer exists.';
    return (e && e.message) || 'Something went wrong.';
  }
  function fail(e) { S.error = explain(e); cb('status'); }
  // A live connection to the trip was refused: this account is not (or no longer) a member.
  function lost(e) {
    if (/permission-denied/.test((e && e.code) || '')) { S.error = 'You are not part of this shared trip any more. Your own marks are still on this phone.'; stop(); cb('status'); }
    else fail(e);
  }
  function withTimeout(p, ms, msg) {
    return Promise.race([p, new Promise(function (_, rej) { setTimeout(function () { rej(new Error(msg)); }, ms); })]);
  }

  function init(onChange) {
    cb = onChange || cb;
    if (!window.firebase) return S;          // the libraries did not load (first visit with no signal)
    try {
      var emu = null;
      try { emu = localStorage.getItem('tm.emu'); } catch (e) {}
      var cfg = CONFIG;
      if (emu) { cfg = JSON.parse(JSON.stringify(CONFIG)); cfg.projectId = 'demo-trail-marks'; }
      firebase.initializeApp(cfg);
      auth = firebase.auth(); db = firebase.firestore();
      if (emu) { auth.useEmulator('http://127.0.0.1:9099', { disableWarnings: true }); db.useEmulator('127.0.0.1', 8080); }
      // Keeps unsent changes on the phone across restarts and sends them when signal returns.
      db.enablePersistence({ synchronizeTabs: true }).catch(function () {});
      S.ready = true;
      auth.onAuthStateChanged(function (u) {
        S.user = u ? { uid: u.uid, name: u.displayName || (u.email || '').split('@')[0] || 'Someone', email: u.email || '' } : null;
        S.error = ''; S.appOwner = false; S.ownerKnown = false;
        watchDevice(); restart(); cb('auth');
        if (u) { myTrips().catch(function () {}); claimOwner(); }
      });
      auth.getRedirectResult().catch(fail);
    } catch (e) { S.ready = false; S.error = 'Sharing could not start on this device.'; }
    return S;
  }

  function signIn() {
    if (!S.ready) return Promise.reject(new Error('Sharing needs a connection the first time you open the app. Try again when you have signal.'));
    var p = new firebase.auth.GoogleAuthProvider();
    p.setCustomParameters({ prompt: 'select_account' });
    return auth.signInWithPopup(p).catch(function (e) {
      if (/popup-blocked|operation-not-supported|web-storage-unsupported/.test(e.code || '')) return auth.signInWithRedirect(p);
      throw new Error(explain(e));
    });
  }
  // Asks Google for permission to save files the app creates into this person's Drive. Must be called from a tap.
  var driveTok = null;
  function driveToken() {
    if (driveTok && driveTok.exp > Date.now() && driveTok.uid === (S.user && S.user.uid)) return Promise.resolve(driveTok.value);
    try { need(); } catch (e) { return Promise.reject(e); }
    try { if (localStorage.getItem('tm.emu')) return Promise.resolve('test-token'); } catch (e) {}
    var p = new firebase.auth.GoogleAuthProvider();
    p.addScope('https://www.googleapis.com/auth/drive.file');
    p.setCustomParameters({ login_hint: S.user.email });
    return auth.currentUser.reauthenticateWithPopup(p).then(function (res) {
      var token = res && res.credential && res.credential.accessToken;
      if (!token) throw new Error('Google did not grant Drive access. Try again and allow it.');
      driveTok = { value: token, exp: Date.now() + 50 * 60 * 1000, uid: S.user.uid };
      return token;
    }, function (e) {
      if (/user-mismatch/.test(e.code || '')) throw new Error('Choose the same Google account you are signed in with (' + S.user.email + ').');
      if (/popup-blocked/.test(e.code || '')) throw new Error('The Google window was blocked. Allow pop-ups for this app and try again.');
      throw new Error(explain(e));
    });
  }
  function signOut() { return S.ready ? auth.signOut() : Promise.resolve(); }

  /* ---------- Several devices on one Google account ---------- */
  // Any number of devices can be signed in to one account: marks, edits and deletes travel between them.
  // Only one of them records the route, because two would overwrite each other's route pieces.
  // devices/{uid} names that device; any other device can take the route over.
  var deviceUnsub = null;
  function deviceId() {
    var id = TM.load('tm.device', '');
    if (!id) { id = Date.now().toString(36) + Math.random().toString(36).slice(2, 10); TM.save('tm.device', id); }
    return id;
  }
  function deviceLabel() {
    var ua = navigator.userAgent || '', kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android device' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'device';
    var app = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone;
    return kind + (app ? ' (home-screen app)' : ' (browser)');
  }
  function watchDevice() {
    if (deviceUnsub) { try { deviceUnsub(); } catch (e) {} deviceUnsub = null; }
    S.device = { state: 'unknown', label: '', at: 0 };
    var u = auth.currentUser;
    if (!u) return;
    var ref = db.collection('devices').doc(u.uid), mine = deviceId();
    deviceUnsub = ref.onSnapshot({ includeMetadataChanges: true }, function (snap) {
      if (auth.currentUser !== u) return;
      var d = snap.exists ? snap.data() : null, was = S.device.state;
      if (!d) {
        // No device records the route yet. Only claim it on a real answer from the server, never from the offline copy.
        if (!snap.metadata.fromCache) ref.set({ id: mine, label: deviceLabel(), at: Date.now() }).catch(function () {});
        return;
      }
      var now = d.id === mine ? 'ok' : 'other';
      if (was === 'ok' && now === 'other') push(true);        // handing the route over: send the last points first
      S.device = { state: now, label: d.label || 'another device', at: d.at || 0 };
      if (was !== now) { restart(); cb('device'); }
    }, function () {});       // no connection: carry on as before
  }
  // True when another device of this account records the route of the open shared trip.
  function routeElsewhere() { return !!(S.user && trip && trip.cloudId && S.device.state === 'other'); }
  // Makes this device the one that records the route. The device that had it keeps syncing and shows the route.
  function useThisDevice() {
    try { need(); } catch (e) { return Promise.reject(e); }
    return withTimeout(db.collection('devices').doc(S.user.uid).set({ id: deviceId(), label: deviceLabel(), at: Date.now() }), 15000, 'No connection. Moving the route to this device needs signal.')
      .catch(function (e) { throw new Error(explain(e)); });
  }
  // Test hook for the local Firebase emulator only.
  function testSignIn(name) {
    return auth.signInWithCredential(firebase.auth.GoogleAuthProvider.credential(JSON.stringify({ sub: name, email: name + '@example.com', email_verified: true, name: name })));
  }
  function need() {
    if (!S.ready) throw new Error('Sharing is not available right now. Open the app once with signal.');
    if (!S.user) throw new Error('Sign in with Google first.');
  }

  /* ---------- Trips ---------- */
  function shareTrip(t) {
    try { need(); } catch (e) { return Promise.reject(e); }
    var ref = db.collection('trips').doc(), me = S.user, members = {};
    members[me.uid] = { name: me.name, email: me.email.toLowerCase() };
    var write = ref.set({ name: t.name, ownerId: me.uid, ownerName: me.name, memberIds: [me.uid], members: members, invited: [], createdAt: Date.now(), closed: !!t.closed, driveFolder: t.driveFolder || null });
    return withTimeout(write, 15000, 'No connection. Sharing a trip needs signal.').then(function () {
      TM.trips.update(t.id, { cloudId: ref.id, ownerId: me.uid });
      return ref.id;
    }, function (e) { throw new Error(/permission-denied/.test(e.code || '') ? 'Only the app owner and people who have been invited to a trip can share trips.' : explain(e)); });
  }
  function parseInvite(text) {
    text = String(text || '').trim();
    var m = /[?&]join=([A-Za-z0-9]{10,40})/.exec(text);
    if (m) return m[1];
    return /^[A-Za-z0-9]{10,40}$/.test(text) ? text : null;
  }
  function peek(cloudId) {
    try { need(); } catch (e) { return Promise.reject(e); }
    return withTimeout(db.collection('trips').doc(cloudId).get({ source: 'server' }), 15000, 'No connection. Joining a trip needs signal.').then(function (snap) {
      if (!snap.exists) throw new Error('That invite does not match a trip. Check the link.');
      var d = snap.data();
      return { name: d.name, ownerName: d.ownerName || 'Someone', closed: !!d.closed, count: (d.memberIds || []).length, isMember: (d.memberIds || []).indexOf(S.user.uid) >= 0, ownerId: d.ownerId };
    }, function (e) {
      if (/permission-denied/.test(e.code || '')) throw new Error('This trip is invite-only, and ' + S.user.email + ' is not on its list. Ask the organizer to add that exact Google address, or sign in with the account they invited.');
      throw new Error(explain(e));
    });
  }
  function join(cloudId) {
    return peek(cloudId).then(function (info) {
      var done = Promise.resolve();
      if (!info.isMember) {
        if (info.closed) throw new Error('“' + info.name + '” is closed, so nobody new can join it.');
        var upd = { memberIds: firebase.firestore.FieldValue.arrayUnion(S.user.uid) };
        upd['members.' + S.user.uid] = { name: S.user.name, email: S.user.email.toLowerCase() };
        done = withTimeout(db.collection('trips').doc(cloudId).update(upd), 15000, 'No connection. Joining a trip needs signal.');
      }
      return done.then(function () {
        return TM.trips.byCloud(cloudId) || TM.trips.add({ name: info.name, cloudId: cloudId, ownerId: info.ownerId, closed: info.closed });
      }, function (e) { throw new Error(explain(e)); });
    });
  }
  // Brings back shared trips you belong to that are not on this phone yet (new phone, or the app was removed).
  function myTrips() {
    if (!S.ready || !S.user) return Promise.resolve();
    return db.collection('trips').where('memberIds', 'array-contains', S.user.uid).get().then(function (snap) {
      var added = 0;
      snap.forEach(function (doc) {
        var d = doc.data();
        if (!TM.trips.byCloud(doc.id)) { TM.trips.add({ name: d.name, cloudId: doc.id, ownerId: d.ownerId, closed: !!d.closed }); added++; }
      });
      if (added) cb('trips');
    });
  }
  function updateTrip(patch) {
    if (!trip || !trip.cloudId) return Promise.resolve();
    try { need(); } catch (e) { return Promise.reject(e); }
    return withTimeout(db.collection('trips').doc(trip.cloudId).update(patch), 15000, 'No connection. This change needs signal.')
      .catch(function (e) { throw new Error(explain(e)); });
  }
  // The first account to sign in becomes the app owner (see firestore.rules).
  function claimOwner(attempt) {
    attempt = attempt || 0;
    var u = auth.currentUser;
    if (!u) return;
    var ref = db.collection('config').doc('owner');
    // Wait for the sign-in token before asking, and always ask the server: a stale or early answer must never decide this.
    u.getIdToken().then(function () { return ref.get({ source: 'server' }); }).then(function (snap) {
      if (snap.exists) return snap.data().uid;
      return ref.set({ uid: u.uid, at: Date.now() }).then(function () { return ref.get({ source: 'server' }); }).then(function (again) { return again.data().uid; });
    }).then(function (ownerUid) {
      if (auth.currentUser !== u) return;
      S.appOwner = ownerUid === u.uid; S.ownerKnown = true; cb('status');
    }).catch(function () {
      if (auth.currentUser === u && attempt < 6) setTimeout(function () { claimOwner(attempt + 1); }, 2000 * (attempt + 1));
    });
  }
  /* ---------- Organizer: who may join ---------- */
  var FV = function () { return firebase.firestore.FieldValue; };
  function invite(addr) {
    addr = String(addr || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) return Promise.reject(new Error('Enter a full email address, like name@gmail.com.'));
    try { need(); } catch (e) { return Promise.reject(e); }
    db.collection('allowed').doc(addr).set({ by: S.user.uid, at: Date.now() }).catch(function () {});
    return updateTrip({ invited: FV().arrayUnion(addr) });
  }
  function uninvite(addr) { return updateTrip({ invited: FV().arrayRemove(addr) }); }
  // Takes a person off the trip and deletes their marks and route from the shared copy.
  function removeMember(uid) {
    var m = S.members.filter(function (x) { return x.uid === uid; })[0], upd = { memberIds: FV().arrayRemove(uid) };
    upd['members.' + uid] = FV().delete();
    if (m && m.email) upd.invited = FV().arrayRemove(m.email);
    var ref = db.collection('trips').doc(trip.cloudId);
    return updateTrip(upd).then(function () {
      return Promise.all(['marks', 'routes', 'photos', 'images', 'chat'].map(function (c) {
        return ref.collection(c).where('uid', '==', uid).get().then(function (snap) {
          var refs = []; snap.forEach(function (d) { refs.push(d.ref); });
          var jobs = [];
          for (var i = 0; i < refs.length; i += 400) { var b = db.batch(); refs.slice(i, i + 400).forEach(function (r) { b.delete(r); }); jobs.push(b.commit()); }
          return Promise.all(jobs);
        });
      }));
    }).catch(function (e) { throw new Error(explain(e)); });
  }
  /* ---------- App owner: clean up (see firestore.rules) ---------- */
  // Only the app owner passes the rules for these. Everything here deletes from the shared copy for everyone;
  // each person's own marks and route stay on their own phone.
  function ownerOnly() { need(); if (!S.appOwner) throw new Error('Only the app owner can use Clean up.'); }
  function fromServer(q) {
    return withTimeout(q.get({ source: 'server' }), 20000, 'No connection. Clean up needs signal.').catch(function (e) { throw new Error(explain(e)); });
  }
  function deleteRefs(refs) {
    var jobs = [];
    for (var i = 0; i < refs.length; i += 400) { var b = db.batch(); refs.slice(i, i + 400).forEach(function (r) { b.delete(r); }); jobs.push(b.commit()); }
    return withTimeout(Promise.all(jobs), 60000, 'No connection. Nothing more was deleted; try again with signal.').catch(function (e) { throw new Error(explain(e)); });
  }
  // Every shared trip in the app, newest first.
  function allTrips() {
    try { ownerOnly(); } catch (e) { return Promise.reject(e); }
    return fromServer(db.collection('trips')).then(function (snap) {
      var list = [];
      snap.forEach(function (doc) {
        var d = doc.data();
        list.push({ cloudId: doc.id, name: d.name || '(no name)', ownerName: d.ownerName || 'Someone', mine: d.ownerId === S.user.uid,
          people: (d.memberIds || []).length, closed: !!d.closed, createdAt: d.createdAt || 0, here: !!TM.trips.byCloud(doc.id) });
      });
      return list.sort(function (a, b) { return b.createdAt - a.createdAt; });
    });
  }
  // The shared photos and clip stills of any trip (cards with thumbnails).
  function tripPhotos(cloudId) {
    try { ownerOnly(); } catch (e) { return Promise.reject(e); }
    return fromServer(db.collection('trips').doc(cloudId).collection('photos')).then(function (snap) {
      var list = [];
      snap.forEach(function (doc) {
        var d = doc.data();
        list.push({ id: doc.id, by: d.by || 'Someone', name: d.name || 'Photo', kind: d.kind === 'video' ? 'video' : 'photo', t: d.t, thumb: thumbUrl(doc.id, d.thumb) });
      });
      return list.sort(function (a, b) { return a.t - b.t; });
    });
  }
  // Deletes one shared photo (its card and the picture) from any trip, whoever shared it.
  function deletePhoto(cloudId, id) {
    try { ownerOnly(); } catch (e) { return Promise.reject(e); }
    var ref = db.collection('trips').doc(cloudId);
    return deleteRefs([ref.collection('photos').doc(id), ref.collection('images').doc(id)]).then(function () {
      if (thumbUrls[id]) { URL.revokeObjectURL(thumbUrls[id]); delete thumbUrls[id]; }
    });
  }
  // Deletes a whole shared trip: its photos, pictures, marks and routes, then the trip itself.
  function deleteTrip(cloudId, onStep) {
    try { ownerOnly(); } catch (e) { return Promise.reject(e); }
    var ref = db.collection('trips').doc(cloudId), step = onStep || function () {}, count = 0;
    function sweep(name) {
      return fromServer(ref.collection(name)).then(function (snap) {
        var refs = []; snap.forEach(function (d) { refs.push(d.ref); });
        count += refs.length;
        return deleteRefs(refs);
      });
    }
    step('Deleting shared photos…');
    // Pictures are deleted by the id of their card first, so they are not downloaded just to be deleted.
    return fromServer(ref.collection('photos')).then(function (snap) {
      var refs = []; snap.forEach(function (d) { refs.push(d.ref, ref.collection('images').doc(d.id)); });
      count += snap.size;
      return deleteRefs(refs);
    }).then(function () { return sweep('images'); })
      .then(function () { step('Deleting marks…'); return sweep('marks'); })
      .then(function () { step('Deleting routes…'); return sweep('routes'); })
      .then(function () { step('Deleting the chat…'); return sweep('chat'); })
      .then(function () { step('Deleting the trip…'); return deleteRefs([ref]); })
      .then(function () {
        // A copy of the trip on this phone goes back to "only on this phone", with its marks and route untouched.
        var local = TM.trips.byCloud(cloudId);
        if (local) {
          var now = TM.trips.update(local.id, { cloudId: null, ownerId: null });
          try { ['tm.sent:', 'tm.rsent:', 'tm.others:'].forEach(function (k) { localStorage.removeItem(k + local.id); }); } catch (e) {}
          if (trip && trip.id === local.id) { trip = now; S.error = ''; restart(); }
          cb('trips');
        }
        return count;
      });
  }
  function inviteUrl(t) { return location.origin + location.pathname.replace(/[^/]*$/, '') + '?join=' + t.cloudId; }

  /* ---------- Live sync for the open trip ---------- */
  function attach(t, ownFn) { trip = t; getOwn = ownFn; restart(); }
  function stop() { unsub.forEach(function (u) { try { u(); } catch (e) {} }); unsub = []; }
  function restart() {
    stop();
    cloudMine = {}; markPending = routePending = 0; S.pending = 0; S.members = []; S.invited = []; S.photos = []; S.chat = []; S.chatOff = false;
    S.others = trip ? TM.load('tm.others:' + trip.id, { marks: [], routes: [] }) : { marks: [], routes: [] };
    if (!S.ready || !S.user || !trip || !trip.cloudId) return;
    var ref = db.collection('trips').doc(trip.cloudId), me = S.user.uid;

    unsub.push(ref.onSnapshot(function (snap) {
      if (!snap.exists) { if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites) { S.error = 'This shared trip was deleted. Your own marks are still on this phone.'; cb('status'); } return; }
      var d = snap.data();
      if (!snap.metadata.hasPendingWrites) S.error = '';
      trip = TM.trips.update(trip.id, { name: d.name, closed: !!d.closed, ownerId: d.ownerId, driveFolder: d.driveFolder || null }) || trip;
      S.members = (d.memberIds || []).map(function (uid) { var c = (d.members || {})[uid] || {}; return { uid: uid, name: c.name || 'Someone', email: c.email || '', owner: uid === d.ownerId, me: uid === me }; });
      S.invited = d.invited || [];
      cb('trip');
    }, lost));

    unsub.push(ref.collection('marks').onSnapshot({ includeMetadataChanges: true }, function (snap) {
      var others = [], mine = {}, pend = 0;
      snap.forEach(function (doc) {
        var d = doc.data();
        if (doc.metadata.hasPendingWrites) pend++;
        if (d.uid === me) mine[doc.id] = d; else if (!d.gone) others.push(d);
      });
      others.sort(function (a, b) { return a.t - b.t; });
      markPending = pend; S.pending = markPending + routePending; S.fromCache = snap.metadata.fromCache;
      S.others.marks = others; cloudMine = mine;
      syncMine();
      TM.save('tm.others:' + trip.id, S.others);
      cb('others');
    }, lost));

    unsub.push(ref.collection('routes').onSnapshot({ includeMetadataChanges: true }, function (snap) {
      var by = {}, pend = 0;
      snap.forEach(function (doc) {
        var d = doc.data();
        if (doc.metadata.hasPendingWrites) pend++;
        (by[d.uid] = by[d.uid] || []).push(d);
      });
      routePending = pend; S.pending = markPending + routePending;
      var names = {}; S.members.forEach(function (m) { names[m.uid] = m.name; });
      var routes = [];
      Object.keys(by).forEach(function (uid) {
        var pts = [];
        by[uid].sort(function (a, b) { return a.i - b.i; }).forEach(function (c) {
          for (var i = 0; i + 3 < c.pts.length; i += 4) pts.push([c.pts[i], c.pts[i + 1], c.pts[i + 2], c.pts[i + 3]]);
        });
        if (uid === me) {                       // your own route coming back
          var tr = getOwn().track, n = tr.length, rs = TM.load('tm.rsent:' + trip.id, null), take;
          var same = pts.length === n && (!n || pts[n - 1][0] === tr[n - 1][0]);
          // Another device records the route: this one shows that route, unless it still holds points it never sent.
          if (S.device.state === 'other') take = !same && (pts.length > n || !rs || rs.n === n);
          // This device records it: take the cloud copy only when it has more (the last points of the device before it).
          else if (S.device.state === 'ok') take = pts.length > n;
          else take = !n && pts.length && !rs;   // not known yet: only restore an empty phone
          if (take) {
            TM.save('tm.rsent:' + trip.id, { n: pts.length, chunks: by[uid].length });
            cb('restoreTrack', pts);
          }
        } else routes.push({ uid: uid, name: by[uid][0].by || names[uid] || 'Someone', pts: pts });
      });
      S.others.routes = routes;
      TM.save('tm.others:' + trip.id, S.others);
      cb('others');
    }, lost));

    // Shared photos and clip stills: small cards with thumbnails. The pictures themselves are fetched when opened.
    unsub.push(ref.collection('photos').onSnapshot({ includeMetadataChanges: true }, function (snap) {
      var list = [];
      snap.forEach(function (doc) {
        var d = doc.data();
        list.push({ id: doc.id, uid: d.uid, by: d.by || 'Someone', mine: d.uid === me, name: d.name || 'Photo', kind: d.kind === 'video' ? 'video' : 'photo',
          t: d.t, dur: d.dur || 0, lat: d.lat == null ? null : d.lat, lon: d.lon == null ? null : d.lon, thumb: thumbUrl(doc.id, d.thumb), pending: doc.metadata.hasPendingWrites });
      });
      list.sort(function (a, b) { return a.t - b.t; });
      S.photos = list; cb('photos');
    }, lost));

    // Chat: the latest messages, live. A refusal here (rules not published yet) must not stop the rest of the trip.
    unsub.push(ref.collection('chat').orderBy('t', 'desc').limit(200).onSnapshot({ includeMetadataChanges: true }, function (snap) {
      var list = [];
      snap.forEach(function (doc) {
        var d = doc.data();
        list.push({ id: doc.id, uid: d.uid, by: d.by || 'Someone', mine: d.uid === me, text: d.text || '', t: d.t || 0, pending: doc.metadata.hasPendingWrites });
      });
      S.chat = list.reverse(); S.chatOff = false; cb('chat');
    }, function () { S.chatOff = true; cb('chat'); }));

    push(true);
  }
  var thumbUrls = {};
  function thumbUrl(id, bytes) {
    if (!bytes) return null;
    if (!thumbUrls[id]) { try { thumbUrls[id] = URL.createObjectURL(new Blob([bytes.toUint8Array()], { type: 'image/jpeg' })); } catch (e) { return null; } }
    return thumbUrls[id];
  }
  function toBytes(blob) {
    if (!blob) return Promise.resolve(null);
    return blob.arrayBuffer().then(function (buf) { return firebase.firestore.Blob.fromUint8Array(new Uint8Array(buf)); });
  }
  // meta: { id, name, kind, t, dur, lat, lon }. full is the reduced-size picture (photos only); omit it to update just the card.
  function sharePhoto(meta, thumbBlob, fullBlob) {
    try { need(); } catch (e) { return Promise.reject(e); }
    if (!trip || !trip.cloudId) return Promise.reject(new Error('Share the trip first, then share photos with it.'));
    if (trip.closed) return Promise.reject(new Error('This trip is closed.'));
    var ref = db.collection('trips').doc(trip.cloudId), me = S.user;
    return Promise.all([toBytes(thumbBlob), toBytes(fullBlob)]).then(function (b) {
      if (b[1]) ref.collection('images').doc(meta.id).set({ uid: me.uid, data: b[1] }).catch(fail);
      var card = { id: meta.id, uid: me.uid, by: me.name, name: meta.name, kind: meta.kind, t: meta.t, dur: meta.dur || 0,
        lat: meta.lat == null ? null : +meta.lat.toFixed(6), lon: meta.lon == null ? null : +meta.lon.toFixed(6), at: Date.now() };
      if (b[0]) card.thumb = b[0];
      ref.collection('photos').doc(meta.id).set(card, { merge: true }).catch(fail);
    });
  }
  // Posts a chat message to everyone on the trip. With no signal it waits on the phone and goes out later.
  function sendChat(text) {
    try { need(); } catch (e) { return Promise.reject(e); }
    text = String(text || '').trim().slice(0, 1000);
    if (!text) return Promise.reject(new Error('Say or type a message first.'));
    if (!trip || !trip.cloudId) return Promise.reject(new Error('Share the trip first; chat goes to the people on it.'));
    if (trip.closed) return Promise.reject(new Error('This trip is closed.'));
    db.collection('trips').doc(trip.cloudId).collection('chat').add({ uid: S.user.uid, by: S.user.name, text: text, t: Date.now() }).catch(fail);
    return Promise.resolve();
  }
  function unsharePhoto(id) {
    if (!S.ready || !S.user || !trip || !trip.cloudId) return;
    var ref = db.collection('trips').doc(trip.cloudId);
    ref.collection('photos').doc(id).delete().catch(fail);
    ref.collection('images').doc(id).delete().catch(fail);
    if (thumbUrls[id]) { URL.revokeObjectURL(thumbUrls[id]); delete thumbUrls[id]; }
  }
  function photoFull(id) {
    if (!S.ready || !S.user || !trip || !trip.cloudId) return Promise.resolve(null);
    return db.collection('trips').doc(trip.cloudId).collection('images').doc(id).get().then(function (snap) {
      return snap.exists ? new Blob([snap.data().data.toUint8Array()], { type: 'image/jpeg' }) : null;
    }, function () { return null; });
  }
  // Your own marks travel between your devices. tm.sent remembers, for each mark, what this device last sent or
  // received; comparing it with the device's copy and the shared copy shows which side changed.
  var GONE = 'x', FIELDS = ['n', 't', 'tag', 'note', 'gps', 'lat', 'lon', 'acc', 'alt', 'ra'];
  // The parts of a mark that travel, as one number. Works on a mark from the phone and on a shared copy.
  function core(m) {
    var d = [m.n, m.t, m.gps || 'none', m.tag || '', m.note || '', !!(m.audio || m.ra)];
    if (m.gps === 'ok') d.push(+(+m.lat).toFixed(6), +(+m.lon).toFixed(6), m.acc == null ? null : Math.round(m.acc), m.alt == null ? null : Math.round(m.alt));
    return hash(JSON.stringify(d));
  }
  function fromDoc(id, d) {
    var m = { id: id, n: d.n, t: d.t, tag: d.tag || '', note: d.note || '', gps: d.gps || 'none', by: d.by || '', ra: !!d.audio };
    if (d.gps === 'ok') { m.lat = d.lat; m.lon = d.lon; m.acc = d.acc == null ? null : d.acc; m.alt = d.alt == null ? null : d.alt; }
    return m;
  }
  // Copies a change made on another device onto the mark held here. Voice audio and other phone-only details stay.
  function patchMark(m, p) { FIELDS.forEach(function (k) { if (p[k] === undefined) delete m[k]; else m[k] = p[k]; }); return m; }
  function syncMine() {
    var own = getOwn(), local = {}, key = 'tm.sent:' + trip.id, sent = TM.load(key, {}), add = [], upd = [], drop = [], changed = false;
    own.marks.forEach(function (m) { local[m.id] = m; });
    Object.keys(cloudMine).forEach(function (id) {
      var d = cloudMine[id], m = local[id], was = sent[id];
      if (d.gone) {                                           // deleted on another device
        if (m) drop.push(id);
        if (was !== GONE) { sent[id] = GONE; changed = true; }
        return;
      }
      if (d.gps === 'wait') return;                           // still waiting for its location on the device that made it
      var now = core(fromDoc(id, d));
      if (!m) { if (was == null) { add.push(fromDoc(id, d)); sent[id] = now; changed = true; } return; }
      if (was === now || was == null || was === GONE) return; // nothing new, or this device's copy is on its way up
      if (core(m) === was) { upd.push(fromDoc(id, d)); sent[id] = now; changed = true; }   // changed elsewhere, untouched here
    });
    if (changed) TM.save(key, sent);
    if (add.length) cb('restoreMarks', add);
    if (upd.length) cb('updateMarks', upd);
    if (drop.length) cb('dropMarks', drop);
  }

  function hash(s) { var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; }
  function markDoc(m) {
    var d = { id: m.id, uid: S.user.uid, by: S.user.name, n: m.n, t: m.t, gps: m.gps || 'none', tag: m.tag || '', note: m.note || '', audio: !!(m.audio || m.ra) };
    if (m.gps === 'ok') {
      d.lat = +m.lat.toFixed(6); d.lon = +m.lon.toFixed(6);
      d.acc = m.acc == null ? null : Math.round(m.acc); d.alt = m.alt == null ? null : Math.round(m.alt);
    }
    return d;
  }
  function push(force) {
    clearTimeout(pushTimer); pushTimer = 0;
    if (!S.ready || !S.user || !trip || !trip.cloudId || trip.closed || !getOwn) return;
    var own = getOwn(), ref = db.collection('trips').doc(trip.cloudId), me = S.user;
    var sentKey = 'tm.sent:' + trip.id, sent = TM.load(sentKey, {}), ids = {}, changed = false;
    function retry(id) { return function (e) { var s = TM.load(sentKey, {}); delete s[id]; TM.save(sentKey, s); fail(e); }; }

    own.marks.forEach(function (m) {
      ids[m.id] = 1;
      var hsh = core(m);
      if (sent[m.id] === hsh || sent[m.id] === GONE) return;
      ref.collection('marks').doc(m.id).set(markDoc(m)).catch(retry(m.id));
      sent[m.id] = hsh; changed = true;
    });
    // Deleted on this device: the shared copy becomes a small "deleted" note, so your other devices delete it too.
    Object.keys(sent).forEach(function (id) {
      if (ids[id] || sent[id] === GONE) return;
      var doc = ref.collection('marks').doc(id);
      doc.set({ id: id, uid: me.uid, by: me.name, n: 0, t: Date.now(), gps: 'none', tag: '', note: '', audio: false, gone: true })
        .catch(function () { doc.delete().catch(fail); });
      sent[id] = GONE; changed = true;
    });
    if (changed) TM.save(sentKey, sent);

    var rKey = 'tm.rsent:' + trip.id, rs = TM.load(rKey, { n: 0, chunks: 0 }), tr = own.track, now = Date.now();
    if (S.device.state !== 'other' && tr.length !== rs.n && (force || tr.length < rs.n || tr.length - rs.n >= 25 || now - lastRoutePush > ROUTE_EVERY_MS)) {
      var from = Math.floor(Math.min(rs.n, tr.length) / CHUNK), total = Math.ceil(tr.length / CHUNK);
      for (var i = from; i < total; i++) {
        var flat = [];
        tr.slice(i * CHUNK, (i + 1) * CHUNK).forEach(function (p) { flat.push(p[0], p[1], p[2], p[3] == null ? null : p[3]); });
        ref.collection('routes').doc(me.uid + '_' + i).set({ uid: me.uid, by: me.name, i: i, pts: flat }).catch(fail);
      }
      for (var j = total; j < rs.chunks; j++) ref.collection('routes').doc(me.uid + '_' + j).delete().catch(fail);
      TM.save(rKey, { n: tr.length, chunks: total });
      lastRoutePush = now;
    }
  }
  // Call after any local change. Changes are grouped and sent a moment later; force sends the route too.
  function touch(force) {
    if (force) { push(true); return; }
    if (!pushTimer) pushTimer = setTimeout(function () { push(false); }, 1500);
  }
  setInterval(function () { push(false); }, ROUTE_EVERY_MS);

  function status() {
    if (!trip || !trip.cloudId) return { code: 'local', text: 'Only on this phone' };
    if (!S.ready) return { code: 'off', text: 'Shared · sync unavailable until the app is opened with signal' };
    if (!S.user) return { code: 'out', text: 'Shared · sign in to sync' };
    if (S.error) return { code: 'error', text: S.error };
    if (trip.closed) return { code: 'closed', text: 'Closed · nothing more can be added' };
    if (S.pending) return { code: 'pending', text: S.pending + (S.pending === 1 ? ' change' : ' changes') + ' waiting for signal' };
    if (navigator.onLine === false || S.fromCache) return { code: 'offline', text: 'Offline · will sync when you have signal' };
    return { code: 'ok', text: 'Shared · up to date' };
  }

  return { patchMark: patchMark, routeElsewhere: routeElsewhere, sendChat: sendChat, useThisDevice: useThisDevice, allTrips: allTrips, tripPhotos: tripPhotos, deletePhoto: deletePhoto, deleteTrip: deleteTrip, apiKey: CONFIG.apiKey, sharePhoto: sharePhoto, unsharePhoto: unsharePhoto, photoFull: photoFull, driveToken: driveToken, invite: invite, uninvite: uninvite, removeMember: removeMember, state: S, init: init, signIn: signIn, signOut: signOut, testSignIn: testSignIn, shareTrip: shareTrip, parseInvite: parseInvite,
    peek: peek, join: join, myTrips: myTrips, updateTrip: updateTrip, inviteUrl: inviteUrl, attach: attach, touch: touch, status: status };
})();
