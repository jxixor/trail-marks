// Shared helpers for the marker (index.html) and the trip map (map.html).
// Mark:  { n, t (ms), lat, lon, acc, alt, tag, note, gps: 'ok' | 'wait' | 'none' }
// Track: [ [t (ms), lat, lon, alt | null], ... ] in time order
var TM = (function () {
  'use strict';
  var GAP_MS = 10 * 60 * 1000;   // a pause longer than this starts a new route segment

  function load(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function fmtTime(t) { var d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function fmtDate(t) { var d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function fmtLocal(t) { return fmtDate(t) + ' ' + fmtTime(t); }
  function fmtOffset(sec) {
    sec = Math.max(0, Math.floor(sec));
    var hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60), ss = sec % 60;
    return (hh ? hh + ':' + pad(mm) : mm) + ':' + pad(ss);
  }
  var useMiles = /^en-US/i.test(navigator.language || '');
  function fmtLength(meters) { return useMiles ? (meters / 1609.344).toFixed(1) + ' mi' : (meters / 1000).toFixed(1) + ' km'; }

  // Great-circle distance in meters.
  function dist(lat1, lon1, lat2, lon2) {
    var r = Math.PI / 180, a = Math.sin((lat2 - lat1) * r / 2), b = Math.sin((lon2 - lon1) * r / 2);
    var h = a * a + Math.cos(lat1 * r) * Math.cos(lat2 * r) * b * b;
    return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function segments(track) {
    var out = [], cur = null;
    track.forEach(function (p, i) {
      if (!cur || p[0] - track[i - 1][0] > GAP_MS) { cur = []; out.push(cur); }
      cur.push(p);
    });
    return out;
  }
  function trackLength(track) {
    var total = 0;
    segments(track).forEach(function (seg) {
      for (var i = 1; i < seg.length; i++) total += dist(seg[i - 1][1], seg[i - 1][2], seg[i][1], seg[i][2]);
    });
    return total;
  }
  // Position on the route at time t, or null when the route says nothing reliable about that moment.
  function locate(track, t) {
    if (!track.length || t < track[0][0] - 60000 || t > track[track.length - 1][0] + 60000) return null;
    var lo = 0, hi = track.length - 1;
    while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (track[mid][0] <= t) lo = mid; else hi = mid; }
    var a = track[lo], b = track[hi];
    if (t <= a[0]) return { lat: a[1], lon: a[2] };
    if (t >= b[0]) return { lat: b[1], lon: b[2] };
    // A long gap is fine if the vehicle barely moved (parked); otherwise we don't know where it was.
    if (b[0] - a[0] > GAP_MS && dist(a[1], a[2], b[1], b[2]) > 200) return null;
    var f = (t - a[0]) / (b[0] - a[0]);
    return { lat: a[1] + (b[1] - a[1]) * f, lon: a[2] + (b[2] - a[2]) * f };
  }

  function xml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function markName(m) { return '#' + m.n + (m.tag ? ' ' + m.tag : ''); }

  /* ---------- Trips: each trip keeps its own marks and route on the phone ---------- */
  function newId() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function ensureTrips() {
    var list = load('tm.trips', null);
    if (list && list.length) return list;
    var id = newId(), old = load('tm.cfg', {});
    list = [{ id: id, name: 'My trip', created: Date.now() }];
    save('tm.trips', list); save('tm.cur', id);
    try {                                   // move marks made before trips existed into this first trip
      ['marks', 'track'].forEach(function (k) {
        var v = localStorage.getItem('tm.' + k);
        if (v) { localStorage.setItem('tm.' + k + ':' + id, v); localStorage.removeItem('tm.' + k); }
      });
    } catch (e) {}
    save('tm.st:' + id, { next: old.next || 1 });
    return list;
  }
  var trips = {
    all: function () { return ensureTrips(); },
    cur: function () {
      var list = ensureTrips(), id = load('tm.cur', null);
      for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
      save('tm.cur', list[0].id); return list[0];
    },
    setCur: function (id) { save('tm.cur', id); },
    add: function (t) { var list = ensureTrips(); t.id = newId(); t.created = Date.now(); list.push(t); save('tm.trips', list); return t; },
    update: function (id, patch) {
      var list = ensureTrips(), hit = null;
      list.forEach(function (t) { if (t.id === id) { for (var k in patch) t[k] = patch[k]; hit = t; } });
      save('tm.trips', list); return hit;
    },
    byCloud: function (cloudId) { return ensureTrips().filter(function (t) { return t.cloudId === cloudId; })[0] || null; }
  };

  // extras: [{ name, t, lat, lon, desc }] — placed photos and clips, written as extra waypoints.
  // others: [{ name, pts }] — other members' routes, written as extra tracks.
  function toGpx(marks, track, extras, others) {
    var out = '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Trail Marks" xmlns="http://www.topografix.com/GPX/1/1">\n';
    marks.forEach(function (m) {
      if (m.gps !== 'ok') return;
      out += '  <wpt lat="' + m.lat.toFixed(6) + '" lon="' + m.lon.toFixed(6) + '">\n' +
        (m.alt != null ? '    <ele>' + m.alt.toFixed(1) + '</ele>\n' : '') +
        '    <time>' + new Date(m.t).toISOString() + '</time>\n' +
        '    <name>' + xml(markName(m)) + '</name>\n' +
        (m.note ? '    <cmt>' + xml(m.note) + '</cmt>\n' : '') +
        '    <desc>' + xml(fmtLocal(m.t) + (m.note ? ' — ' + m.note : '')) + '</desc>\n' +
        (m.by ? '    <src>' + xml(m.by) + '</src>\n' : '') +
        '    <type>' + xml(m.tag || 'Mark') + '</type>\n  </wpt>\n';
    });
    (extras || []).forEach(function (x) {
      out += '  <wpt lat="' + x.lat.toFixed(6) + '" lon="' + x.lon.toFixed(6) + '">\n' +
        '    <time>' + new Date(x.t).toISOString() + '</time>\n' +
        '    <name>' + xml(x.name) + '</name>\n    <desc>' + xml(x.desc) + '</desc>\n    <type>Media</type>\n  </wpt>\n';
    });
    [{ name: 'Route', pts: track }].concat(others || []).forEach(function (r) {
      if (!r.pts.length) return;
      out += '  <trk>\n    <name>' + xml(r.name) + '</name>\n';
      segments(r.pts).forEach(function (seg) {
        out += '    <trkseg>\n';
        seg.forEach(function (p) {
          out += '      <trkpt lat="' + p[1].toFixed(5) + '" lon="' + p[2].toFixed(5) + '">' +
            (p[3] != null ? '<ele>' + p[3] + '</ele>' : '') + '<time>' + new Date(p[0]).toISOString() + '</time></trkpt>\n';
        });
        out += '    </trkseg>\n';
      });
      out += '  </trk>\n';
    });
    return out + '</gpx>\n';
  }

  function toKml(marks, track, extras, others, title) {
    var out = '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n<Document>\n  <name>' + xml(title || 'Trail Marks ' + fmtDate(Date.now())) + '</name>\n' +
      '  <Style id="route"><LineStyle><color>ff1f64f2</color><width>4</width></LineStyle></Style>\n';
    [{ name: 'Route', pts: track }].concat(others || []).forEach(function (r) { segments(r.pts).forEach(function (seg, i) {
      out += '  <Placemark>\n    <name>' + xml(r.name) + ' ' + (i + 1) + '</name>\n    <styleUrl>#route</styleUrl>\n    <LineString><tessellate>1</tessellate><coordinates>\n';
      out += seg.map(function (p) { return p[2].toFixed(5) + ',' + p[1].toFixed(5) + (p[3] != null ? ',' + p[3] : ''); }).join(' ');
      out += '\n    </coordinates></LineString>\n  </Placemark>\n';
    }); });
    function point(name, desc, t, lat, lon) {
      out += '  <Placemark>\n    <name>' + xml(name) + '</name>\n    <description>' + xml(desc) + '</description>\n' +
        '    <TimeStamp><when>' + new Date(t).toISOString() + '</when></TimeStamp>\n' +
        '    <Point><coordinates>' + lon.toFixed(6) + ',' + lat.toFixed(6) + '</coordinates></Point>\n  </Placemark>\n';
    }
    marks.forEach(function (m) { if (m.gps === 'ok') point(markName(m) + (m.by ? ' · ' + m.by : ''), fmtLocal(m.t) + (m.note ? ' — ' + m.note : ''), m.t, m.lat, m.lon); });
    (extras || []).forEach(function (x) { point(x.name, x.desc, x.t, x.lat, x.lon); });
    return out + '</Document>\n</kml>\n';
  }

  // Reads a GPX from this app or any other tracker: waypoints become marks, track points become the route.
  function parseGpx(text) {
    var doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length || !doc.getElementsByTagName('gpx').length) throw new Error('not a GPX file');
    function child(el, name) {
      for (var i = 0; i < el.children.length; i++) if (el.children[i].localName === name) return el.children[i].textContent.trim();
      return '';
    }
    var marks = [], track = [], routes = [], n = 0;
    Array.prototype.forEach.call(doc.getElementsByTagName('wpt'), function (w) {
      var lat = parseFloat(w.getAttribute('lat')), lon = parseFloat(w.getAttribute('lon')), t = Date.parse(child(w, 'time'));
      if (isNaN(lat) || isNaN(lon) || child(w, 'type') === 'Media') return;
      var name = child(w, 'name'), num = /^#(\d+)/.exec(name), type = child(w, 'type'), ele = parseFloat(child(w, 'ele'));
      n = num ? Number(num[1]) : n + 1;
      marks.push({ id: 'i' + marks.length, by: child(w, 'src') || undefined, n: n, t: isNaN(t) ? null : t, lat: lat, lon: lon, alt: isNaN(ele) ? null : ele, gps: 'ok',
        tag: num ? (type === 'Mark' ? '' : type) : name, note: child(w, 'cmt') || (num ? '' : child(w, 'desc')) });
    });
    function points(el, tag) {
      var pts = [];
      Array.prototype.forEach.call(el.getElementsByTagName(tag), function (p) {
        var lat = parseFloat(p.getAttribute('lat')), lon = parseFloat(p.getAttribute('lon')), t = Date.parse(child(p, 'time')), ele = parseFloat(child(p, 'ele'));
        if (isNaN(lat) || isNaN(lon) || isNaN(t)) return;
        pts.push([t, lat, lon, isNaN(ele) ? null : Math.round(ele)]);
      });
      return pts.sort(function (a, b) { return a[0] - b[0]; });
    }
    // The first track is the main route; any further tracks are other people's routes.
    Array.prototype.forEach.call(doc.getElementsByTagName('trk'), function (trk, i) {
      var pts = points(trk, 'trkpt');
      if (i === 0) track = pts; else if (pts.length) routes.push({ name: child(trk, 'name') || 'Route ' + (i + 1), pts: pts });
    });
    if (!track.length) track = points(doc, 'rtept');
    return { marks: marks.filter(function (m) { return m.t != null; }), track: track, routes: routes };
  }

  function csvCell(v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
  function toCsvText(rows) { return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n'; }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    return Promise.resolve(false);
  }
  // Uses the phone's share sheet when it can send files; otherwise a normal download. Resolves with a status line.
  function sendFile(name, text, type) {   // text may also be a Blob
    var file = null;
    try { file = new File([text], name, { type: type }); } catch (e) {}
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      return navigator.share({ files: [file], title: name }).then(function () { return 'Shared ' + name + '.'; }, function () { return 'Share cancelled.'; });
    }
    var url = URL.createObjectURL(new Blob([text], { type: type }));
    var a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    return Promise.resolve('Saved ' + name + ' to your downloads.');
  }
  // Voice notes are kept as audio blobs in the browser's database, keyed by mark id.
  var dbp = null;
  function db() {
    if (!dbp) dbp = new Promise(function (res, rej) {
      var r = indexedDB.open('trail-marks', 2);
      r.onupgradeneeded = function () {
        ['audio', 'media'].forEach(function (name) { if (!r.result.objectStoreNames.contains(name)) r.result.createObjectStore(name); });
      };
      r.onsuccess = function () { r.result.onversionchange = function () { r.result.close(); dbp = null; }; res(r.result); };
      r.onerror = r.onblocked = function () { dbp = null; rej(r.error); };
    });
    return dbp;
  }
  function dbOp(store, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var tx = d.transaction(store, mode), rq = fn(tx.objectStore(store));
        tx.oncomplete = function () { res(rq && rq.result); };
        tx.onerror = tx.onabort = function () { rej(tx.error); };
      });
    });
  }
  function audioPut(id, blob) { return dbOp('audio', 'readwrite', function (s) { return s.put(blob, id); }); }
  function audioGet(id) { return dbOp('audio', 'readonly', function (s) { return s.get(id); }).catch(function () { return null; }); }
  function audioDel(id) { return dbOp('audio', 'readwrite', function (s) { return s.delete(id); }).catch(function () {}); }
  function audioClear() { return dbOp('audio', 'readwrite', function (s) { return s.clear(); }).catch(function () {}); }
  // Photos and clips placed on the trip map are remembered here (details and a thumbnail, not the file itself).
  function mediaPut(rec) { return dbOp('media', 'readwrite', function (s) { return s.put(rec, rec.id); }).catch(function () {}); }
  function mediaDel(id) { return dbOp('media', 'readwrite', function (s) { return s.delete(id); }).catch(function () {}); }
  function mediaAll() { return dbOp('media', 'readonly', function (s) { return s.getAll(); }).then(function (r) { return r || []; }, function () { return []; }); }

  // Reduces a dense route (a tracker logging every second) to a point about every `gap` meters.
  function thin(track, gap) {
    var out = [];
    track.forEach(function (p, i) {
      var last = out[out.length - 1];
      if (!last || i === track.length - 1 || p[0] - track[i - 1][0] > GAP_MS || dist(last[1], last[2], p[1], p[2]) >= gap) out.push([p[0], +p[1].toFixed(5), +p[2].toFixed(5), p[3] == null ? null : p[3]]);
    });
    return out;
  }

  function stamp() { return fmtDate(Date.now()).replace(/-/g, ''); }

  return { trips: trips, load: load, save: save, pad: pad, fmtTime: fmtTime, fmtDate: fmtDate, fmtLocal: fmtLocal, fmtOffset: fmtOffset, fmtLength: fmtLength,
    dist: dist, segments: segments, trackLength: trackLength, locate: locate, toGpx: toGpx, toKml: toKml, parseGpx: parseGpx,
    toCsvText: toCsvText, copyText: copyText, mediaPut: mediaPut, mediaDel: mediaDel, mediaAll: mediaAll, thin: thin, audioPut: audioPut, audioGet: audioGet, audioDel: audioDel, audioClear: audioClear, sendFile: sendFile, stamp: stamp, GAP_MS: GAP_MS };
})();
