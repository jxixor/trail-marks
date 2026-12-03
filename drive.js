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
  // Makes a trip photo folder in the person's Drive that anyone with the link can view (so the Trip map can read it).
  function createShared(token, name) {
    return folder(token, name).then(function (id) {
      return call(token, API + '/' + id + '/permissions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' }) }).then(function () { return id; });
    });
  }
  function alive(token, id) {
    if (!id) return Promise.resolve(false);
    return call(token, API + '/' + id + '?fields=id,trashed').then(function (f) { return !f.trashed; }, function (e) { if (e.status === 404) return false; throw e; });
  }

  // job: { key, folderName, files: [{ name, mime, content }], extras: [{ bucket, folder, items: [{ id, name, mime, blob | load() }] }], onStep(text) }
  // Remembers the Drive folder and file ids per trip, so saving again updates the same copy instead of making a new one.
  function save(token, job) {
    var key = 'tm.drive:' + job.key, st = TM.load(key, { files: {}, audio: {} }), step = job.onStep || function () {};
    st.files = st.files || {}; st.sub = st.sub || {};
    if (st.voiceFolderId && !st.sub.audio) st.sub.audio = st.voiceFolderId;
    step('Checking your Drive folder…');
    return alive(token, st.folderId).then(function (ok) {
      if (ok) return st.folderId;
      st = { files: {}, sub: {} };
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
      // Sub-folders (voice notes, shared photos): only items not saved before are uploaded.
      (job.extras || []).forEach(function (x) {
        st[x.bucket] = st[x.bucket] || {};
        var fresh = x.items.filter(function (a) { return !st[x.bucket][a.id]; });
        if (!fresh.length) return;
        chain = chain.then(function () {
          return alive(token, st.sub[x.bucket]).then(function (ok) {
            if (ok) return null;
            return folder(token, x.folder, st.folderId).then(function (id) { st.sub[x.bucket] = id; st[x.bucket] = {}; TM.save(key, st); });
          });
        });
        fresh.forEach(function (a, i) {
          chain = chain.then(function () {
            step('Saving ' + x.folder.toLowerCase() + ': ' + (i + 1) + ' of ' + fresh.length + '…');
            return Promise.resolve(a.blob || a.load()).then(function (blob) {
              if (!blob) return null;
              return upload(token, null, { name: a.name, parents: [st.sub[x.bucket]] }, a.mime, blob).then(function (r) { st[x.bucket][a.id] = r.id; TM.save(key, st); });
            });
          });
        });
      });
      return chain;
    }).then(function () {
      st.savedAt = Date.now(); TM.save(key, st);
      var counts = {};
      (job.extras || []).forEach(function (x) { counts[x.bucket] = Object.keys(st[x.bucket] || {}).length; });
      return { url: 'https://drive.google.com/drive/folders/' + st.folderId, files: job.files.length, counts: counts };
    });
  }
  function info(tripId) { return TM.load('tm.drive:' + tripId, null); }
  // Moves the trip's saved folder to the Drive trash (Drive keeps it there for 30 days) and forgets it on this phone.
  function trash(token, tripId) {
    var key = 'tm.drive:' + tripId, st = TM.load(key, null);
    if (!st || !st.folderId) return Promise.resolve(false);
    return call(token, API + '/' + st.folderId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) })
      .catch(function (e) { if (e.status !== 404) throw e; })      // already gone from Drive
      .then(function () { try { localStorage.removeItem(key); } catch (e) {} return true; });
  }

  /* ---------- The trip's photo folder: a normal Drive folder shared as "anyone with the link can view" ---------- */
  function parseFolder(text) {
    text = String(text || '').trim();
    var m = /\/folders\/([A-Za-z0-9_-]{10,})/.exec(text) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(text) || /^([A-Za-z0-9_-]{15,})$/.exec(text);
    return m ? m[1] : null;
  }
  function pub(url) {
    return fetch(url).then(function (res) {
      return res.text().then(function (text) {
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (e) {}
        if (res.ok) return body;
        var msg = (body && body.error && body.error.message) || '', err;
        if (res.status === 404) err = new Error('That folder cannot be read. In Google Drive, open the folder\'s Share settings and set General access to "Anyone with the link" (Viewer).');
        else if (res.status === 403 && /denied on the service|has not been used|is disabled|blocked|not been enabled/i.test(msg)) err = new Error('The app is not allowed to read Google Drive yet. The app owner needs to turn on the Google Drive API and let the app\'s key use it.');
        else if (res.status === 403 || res.status === 429) err = new Error('Google Drive is limiting requests right now. Try again in a few minutes.');
        else err = new Error('Google Drive error' + (msg ? ': ' + msg : ' (' + res.status + ').'));
        err.status = res.status; throw err;
      });
    }, function () { throw new Error('No connection. Reading the trip photo folder needs signal.'); });
  }
  function checkFolder(id, key) {
    return pub(API + '/' + id + '?fields=id,name,mimeType&supportsAllDrives=true&key=' + key).then(function (f) {
      if (f.mimeType !== 'application/vnd.google-apps.folder') throw new Error('That link is a file, not a folder. Paste the link to the folder.');
      return f;
    });
  }
  // Every photo and video in the folder and its sub-folders (three levels deep, up to 3000 files).
  function listFolder(id, key) {
    var out = [], queue = [{ id: id, depth: 0 }];
    var fields = 'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,imageMediaMetadata(time,location),videoMediaMetadata(durationMillis),owners(displayName),lastModifyingUser(displayName))';
    function page(folder, token) {
      var url = API + '?q=' + encodeURIComponent("'" + folder.id + "' in parents and trashed = false") + '&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=' + encodeURIComponent(fields) + '&key=' + key + (token ? '&pageToken=' + encodeURIComponent(token) : '');
      return pub(url).then(function (r) {
        (r.files || []).forEach(function (f) {
          if (f.mimeType === 'application/vnd.google-apps.folder') { if (folder.depth < 3) queue.push({ id: f.id, depth: folder.depth + 1 }); return; }
          var isVideo = /^video\//.test(f.mimeType) || /\.(mp4|mov|m4v|insv|360)$/i.test(f.name), isPhoto = /^image\//.test(f.mimeType);
          if ((!isVideo && !isPhoto) || out.length >= 3000) return;
          var im = f.imageMediaMetadata || {}, loc = im.location || {};
          out.push({ id: f.id, name: f.name, kind: isVideo ? 'video' : 'photo', mime: f.mimeType, size: Number(f.size) || 0, created: Date.parse(f.createdTime), modified: Date.parse(f.modifiedTime),
            exifTime: im.time || null, lat: typeof loc.latitude === 'number' ? loc.latitude : null, lon: typeof loc.longitude === 'number' ? loc.longitude : null,
            dur: f.videoMediaMetadata && f.videoMediaMetadata.durationMillis ? Number(f.videoMediaMetadata.durationMillis) / 1000 : 0,
            by: (f.owners && f.owners[0] && f.owners[0].displayName) || (f.lastModifyingUser && f.lastModifyingUser.displayName) || '' });
        });
        return r.nextPageToken ? page(folder, r.nextPageToken) : null;
      });
    }
    function next() { return queue.length ? page(queue.shift()).then(next) : out; }
    return next();
  }
  function mediaUrl(id, key) { return API + '/' + id + '?alt=media&key=' + key; }
  function thumb(id, width) { return 'https://drive.google.com/thumbnail?id=' + id + '&sz=w' + width; }
  function viewUrl(id) { return 'https://drive.google.com/file/d/' + id + '/view'; }
  function folderUrl(id) { return 'https://drive.google.com/drive/folders/' + id; }
  // Reads byte ranges of a file in the folder, so a video's capture time and GPS can be read without downloading it.
  function reader(id, size, key) {
    return { size: size, max: 16e6, read: function (a, b) {
      return fetch(mediaUrl(id, key), { headers: { Range: 'bytes=' + a + '-' + (b - 1) } }).then(function (res) {
        if (!res.ok) throw new Error('range read failed');
        // A server that ignores Range answers 200 with the whole file: keep only the bytes asked for.
        return res.arrayBuffer().then(function (buf) { return res.status === 206 ? buf : buf.slice(a, b); });
      });
    } };
  }
  function fetchBlob(id, key) { return fetch(mediaUrl(id, key)).then(function (res) { return res.ok ? res.blob() : null; }, function () { return null; }); }

  return { save: save, info: info, trash: trash, createShared: createShared, parseFolder: parseFolder, checkFolder: checkFolder, listFolder: listFolder, mediaUrl: mediaUrl, thumb: thumb, viewUrl: viewUrl, folderUrl: folderUrl, reader: reader, fetchBlob: fetchBlob };
})();
