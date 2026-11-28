// Saves a copy of a trip into the signed-in person's own Google Drive.
// Uses the limited "drive.file" permission: the app can only see and change files it created itself.
var Drive = (function () {
  'use strict';
  var API = 'https://www.googleapis.com/drive/v3/files', UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

  function explain(status, body) {
    var msg = (body && body.error && body.error.message) || '';
    if (status === 401) return 'Google sign-in expired. Tap the button again.';
    if (status === 403 && /has not been used|is disabled|accessNotConfigured/i.test(msg)) return 'The Google Drive API is not turned on for this app yet. The app owner needs to enable it in Google Cloud.';
    if (status === 403 && /storage|quota/i.test(msg)) return 'Your Google Drive is full.';
    if (status === 403) return 'Google Drive refused this. Allow the Drive permission when Google asks.';
    return 'Google Drive error' + (msg ? ': ' + msg : ' (' + status + ').');
  }
  function call(token, url, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ Authorization: 'Bearer ' + token }, opts.headers || {});
    return fetch(url, opts).then(function (res) {
      return res.text().then(function (text) {
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (e) {}
        if (!res.ok) { var err = new Error(explain(res.status, body)); err.status = res.status; throw err; }
        return body;
      });
    }, function () { throw new Error('No connection. Saving to Google Drive needs signal.'); });
  }
  // Creates a file (id == null) or replaces the content of an existing one.
  function upload(token, id, meta, mime, content) {
    var boundary = 'tm' + Math.random().toString(36).slice(2);
    var body = new Blob([
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(id ? { name: meta.name } : meta) + '\r\n',
      '--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n', content, '\r\n--' + boundary + '--'
    ]);
    return call(token, (id ? UPLOAD + '/' + id : UPLOAD) + '?uploadType=multipart&fields=id', {
      method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body: body
    });
  }
  function folder(token, name, parent) {
    var meta = { name: name, mimeType: 'application/vnd.google-apps.folder' };
    if (parent) meta.parents = [parent];
    return call(token, API + '?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) }).then(function (f) { return f.id; });
  }
  function alive(token, id) {
    if (!id) return Promise.resolve(false);
    return call(token, API + '/' + id + '?fields=id,trashed').then(function (f) { return !f.trashed; }, function (e) { if (e.status === 404) return false; throw e; });
  }

  // job: { key, folderName, files: [{ name, mime, content }], audio: [{ id, name, mime, blob }], onStep(text) }
  // Remembers the Drive folder and file ids per trip, so saving again updates the same copy instead of making a new one.
  function save(token, job) {
    var key = 'tm.drive:' + job.key, st = TM.load(key, { files: {}, audio: {} }), step = job.onStep || function () {};
    st.files = st.files || {}; st.audio = st.audio || {};
    step('Checking your Drive folder…');
    return alive(token, st.folderId).then(function (ok) {
      if (ok) return st.folderId;
      st = { files: {}, audio: {} };
      return folder(token, job.folderName).then(function (id) { st.folderId = id; TM.save(key, st); return id; });
    }).then(function () {
      var chain = Promise.resolve();
      job.files.forEach(function (f, i) {
        chain = chain.then(function () {
          step('Saving ' + f.name + ' (' + (i + 1) + ' of ' + job.files.length + ')…');
          return upload(token, st.files[f.name], { name: f.name, parents: [st.folderId] }, f.mime, f.content).catch(function (e) {
            if (e.status !== 404) throw e;                    // the file was deleted in Drive: make it again
            return upload(token, null, { name: f.name, parents: [st.folderId] }, f.mime, f.content);
          }).then(function (r) { st.files[f.name] = r.id; TM.save(key, st); });
        });
      });
      var fresh = (job.audio || []).filter(function (a) { return !st.audio[a.id]; });
      if (fresh.length) chain = chain.then(function () {
        return alive(token, st.voiceFolderId).then(function (ok) {
          if (ok) return null;
          return folder(token, 'Voice notes', st.folderId).then(function (id) { st.voiceFolderId = id; st.audio = {}; TM.save(key, st); });
        });
      });
      fresh.forEach(function (a, i) {
        chain = chain.then(function () {
          step('Saving voice note ' + (i + 1) + ' of ' + fresh.length + '…');
          return upload(token, null, { name: a.name, parents: [st.voiceFolderId] }, a.mime, a.blob).then(function (r) { st.audio[a.id] = r.id; TM.save(key, st); });
        });
      });
      return chain;
    }).then(function () {
      st.savedAt = Date.now(); TM.save(key, st);
      return { url: 'https://drive.google.com/drive/folders/' + st.folderId, files: job.files.length, audio: Object.keys(st.audio).length };
    });
  }
  function info(tripId) { return TM.load('tm.drive:' + tripId, null); }

  return { save: save, info: info };
})();
