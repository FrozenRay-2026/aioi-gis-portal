/* 【非公式】あいおい公開型GIS 共通エンジン
   データは複製・保存せず、中継（aioi-gis-proxy）経由で公開先GeoJSON/COGを参照する。
   中継が使えない場合は公開先への直接参照にフォールバックする。
   図式は各データセットのQGISプロジェクト（qgz）の値を config.json に抽出して再現する。 */
(function () {
'use strict';
var LAT = 34.83;
var PROXY_BASE = 'https://aioi-gis-proxy.chaton-rw.workers.dev/proxy?url=';
function dataUrl(url, source) {
  if (!url || source === 'direct') return url;
  try {
    var host = new URL(url).hostname;
    if (host === 'www.geospatial.jp' || host === 'gsic-opendata.s3.amazonaws.com') {
      return PROXY_BASE + encodeURIComponent(url);
    }
  } catch (e) {}
  return url;
}
function pxPerMeter(zoom) { return 256 * Math.pow(2, zoom) / (40075016.686 * Math.cos(LAT * Math.PI / 180)); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }

fetch('config.json').then(function (r) { if (!r.ok) throw new Error('config'); return r.json(); }).then(init).catch(function () {
  document.getElementById('map').innerHTML = '<p style="padding:20px">設定の読み込みに失敗しました。</p>';
});

function init(cfg) {
  document.title = cfg.datasetTitle + '｜【非公式】あいおい公開型GIS';
  document.getElementById('pageTitle').textContent = cfg.title;
  document.getElementById('pageSubtitle').textContent = cfg.datasetTitle + ' 公開型GIS';
  document.getElementById('sourceLine').textContent = '出典：' + cfg.datasetTitle + '（姫路市・播磨圏域連携中枢都市圏オープンデータカタログ）';
  document.getElementById('licenseLine').textContent = 'ライセンス：' + cfg.license;
  var sl = document.getElementById('sourceLink'); sl.href = cfg.sourceUrl;
  if (cfg.qgzUrl) { var q = document.getElementById('qgzLink'); q.href = cfg.qgzUrl; q.textContent = 'QGISプロジェクト（' + (cfg.qgzName || 'qgz') + '）'; }
  else document.getElementById('qgzLine').hidden = true;
  if (cfg.notes && cfg.notes.length) {
    var cl = document.getElementById('copyrightLabel');
    cl.innerHTML = cfg.notes.map(esc).join('<br>'); cl.hidden = false;
  }
  document.getElementById('footerLine').textContent = '個人運営・非公式｜相生市とは無関係です｜出典：' + cfg.datasetTitle + '（PDL1.0）｜データは中継経由で公開先を参照（複製なし）';

  var iv = cfg.initialView || { lat: 34.828, lon: 134.442, zoom: 17 };
  var map = L.map('map', { maxZoom: 22, zoomControl: true }).setView([iv.lat, iv.lon], iv.zoom);
  L.control.scale({ imperial: false }).addTo(map);

  /* 背景地図: 独立チェック・乗算重ね */
  var basemapStates = [];
  (cfg.basemaps || []).forEach(function (b, i) {
    var paneName = 'basemap' + i;
    map.createPane(paneName); map.getPane(paneName).style.zIndex = 200 + i;
    map.getPane(paneName).style.mixBlendMode = 'multiply';
    var layer = L.tileLayer(b.url, { pane: paneName, maxZoom: 22, maxNativeZoom: b.maxNativeZoom || 18, minZoom: b.minZoom || 0, attribution: b.attribution || '', opacity: b.opacity == null ? 1 : b.opacity });
    var st = { def: b, layer: layer, checked: !!b.checked };
    basemapStates.push(st);
    if (st.checked) layer.addTo(map);
  });

  /* レイヤ状態 */
  var states = new Map();
  (cfg.layers || []).forEach(function (def) {
    var paneName = 'pane' + def.pane;
    if (!map.getPane(paneName)) { map.createPane(paneName); map.getPane(paneName).style.zIndex = def.pane; if (def.blendMode === 'multiply') map.getPane(paneName).style.mixBlendMode = 'multiply'; }
    states.set(def.id, { def: def, checked: def.checked !== false, data: null, layer: null, labelLayer: null, loading: false, error: false, noteEl: null, checkbox: null });
  });

  buildTree(cfg, states, basemapStates, refreshAll);
  buildLegend(cfg);

  /* 同時取得2件制限＋自動再試行 */
  var loadQueue = [], activeLoads = 0;
  function loadLayer(state) {
    if (state.loading) return; /* 読み込み中・キュー待ちの重複投入を防ぐ（枠を塞がない） */
    state.loading = true; state.error = false;
    if (state.noteEl) { state.noteEl.textContent = '（読み込み中…）'; state.noteEl.className = 'layer-note loading'; }
    loadQueue.push(state);
    /* 注記レイヤ（幅員数値等）を最優先で読み、大容量FGBで枠を塞がない。
       次に小さいレイヤを先に読む */
    loadQueue.sort(function (a, b) {
      var aa = a.def.isAnnotation ? 0 : 1, ba = b.def.isAnnotation ? 0 : 1;
      if (aa !== ba) return aa - ba;
      var dz = (a.def.minZoom || 0) - (b.def.minZoom || 0);
      return dz !== 0 ? dz : (a.def.sizeBytes || 0) - (b.def.sizeBytes || 0);
    });
    pump();
  }
  function pump() {
    while (activeLoads < 2 && loadQueue.length) {
      var st = loadQueue.shift(); activeLoads++;
      fetchWithRetry(st).finally(function () { activeLoads--; pump(); });
    }
  }
  async function fetchWithRetry(state) {
    var waits = [0, 1000, 2000, 4000];
    for (var attempt = 0; attempt < waits.length; attempt++) {
      if (waits[attempt]) {
        if (state.noteEl) state.noteEl.textContent = '（読み込み再試行中… ' + attempt + '/' + (waits.length - 1) + '）';
        await new Promise(function (res) { setTimeout(res, waits[attempt]); });
      }
      /* 中継を2回試し、だめなら直接参照にフォールバック */
      var source = attempt < 2 ? 'proxy' : 'direct';
      try {
        if (state.def.kind === 'cog') { await buildCogLayer(state, source); }
        else if (state.def.fgbUrl && (!state.def.url || (state.def.sizeBytes || 0) > 8000000)) { await loadFgbBbox(state, source); }
        else {
          /* 接続が止まったまま枠を塞がないようタイムアウトを付ける */
          var ctrl = window.AbortController ? new AbortController() : null;
          var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 45000) : null;
          try {
            var res = await fetch(dataUrl(state.def.url, source), ctrl ? { signal: ctrl.signal } : undefined);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            state.data = await res.json();
          } finally { if (timer) clearTimeout(timer); }
          state.layer = buildLayer(state);
        }
        state.error = false; state.loading = false;
        /* 描画側の例外で取得失敗扱いにして再取得しない */
        try { refreshAll(); } catch (e2) { if (window.console) console.error(e2); }
        return;
      } catch (e) {
        if (attempt === waits.length - 1) {
          state.error = true; state.loading = false;
          if (state.noteEl) { state.noteEl.textContent = '（読み込み失敗：公開先に接続できません）'; state.noteEl.className = 'layer-note error'; }
        }
      }
    }
  }

  async function loadFgbBbox(state, source) {
    /* 大容量レイヤはFGBを表示範囲だけRange取得（中継経由、複製なし） */
    if (!window.flatgeobuf) await loadScript('https://unpkg.com/flatgeobuf@3.37.1/dist/flatgeobuf-geojson.min.js');
    var b = map.getBounds().pad(0.3);
    var rect = { minX: b.getWest(), minY: b.getSouth(), maxX: b.getEast(), maxY: b.getNorth() };
    var features = [];
    /* 接続が止まったまま同時取得の枠を塞がないよう全体にタイムアウトを付ける */
    var deadline = Date.now() + 60000;
    for await (var f of flatgeobuf.deserialize(dataUrl(state.def.fgbUrl, source), rect)) {
      features.push(f);
      if (features.length >= 60000) break;
      if (Date.now() > deadline) throw new Error('FGB timeout');
    }
    state.data = { type: 'FeatureCollection', features: features };
    state._fgbBounds = b;
    if (state.layer && map.hasLayer(state.layer)) map.removeLayer(state.layer);
    state.layer = buildLayer(state);
  }
  async function buildCogLayer(state, source) {
    /* COG参照: geotiff.jsでRange取得し、EPSG:6673→Webメルカトル変換してGridLayer描画。
       中継経由（COGのRangeは中継がS3署名URLへリダイレクト）。データは複製・変換しない。 */
    if (!window.GeoTIFF) await loadScript('https://unpkg.com/geotiff@2.1.3/dist-browser/geotiff.js');
    if (!window.proj4) await loadScript('https://unpkg.com/proj4@2.11.0/dist/proj4.js');
    var def = state.def;
    var tiff = await GeoTIFF.fromUrl(dataUrl(def.url, source));
    var imageCount = await tiff.getImageCount();
    var to6673 = proj4(def.proj4);
    var CogLayer = L.GridLayer.extend({
      createTile: function (coords, done) {
        var tile = document.createElement('canvas');
        tile.width = tile.height = 256;
        var ctx = tile.getContext('2d');
        var nw = map.unproject([coords.x * 256, coords.y * 256], coords.z);
        var se = map.unproject([(coords.x + 1) * 256, (coords.y + 1) * 256], coords.z);
        var pNW = to6673.forward([nw.lng, nw.lat]);
        var pSE = to6673.forward([se.lng, se.lat]);
        var b = def.bounds;
        if (pSE[0] < b.xmin || pNW[0] > b.xmax || pNW[1] < b.ymin || pSE[1] > b.ymax) { setTimeout(function () { done(null, tile); }, 0); return tile; }
        /* 必要な解像度に合うオーバービューを選ぶ */
        var tileWidthM = Math.abs(pSE[0] - pNW[0]);
        var targetRes = tileWidthM / 256;
        var overview = 0;
        for (var i = 0; i < imageCount; i++) {
          if (def.pixelSizeM * Math.pow(2, i) <= targetRes * 1.5) overview = i;
        }
        tiff.getImage(overview).then(function (image) {
          var scale = Math.pow(2, overview);
          var x0 = Math.max(0, Math.floor((pNW[0] - b.xmin) / (def.pixelSizeM * scale)));
          var x1 = Math.min(image.getWidth(), Math.ceil((pSE[0] - b.xmin) / (def.pixelSizeM * scale)));
          var y0 = Math.max(0, Math.floor((b.ymax - pNW[1]) / (def.pixelSizeM * scale)));
          var y1 = Math.min(image.getHeight(), Math.ceil((b.ymax - pSE[1]) / (def.pixelSizeM * scale)));
          if (x1 <= x0 || y1 <= y0) { done(null, tile); return; }
          return image.readRasters({ window: [x0, y0, x1, y1], interleave: true }).then(function (data) {
            var w = x1 - x0, h = y1 - y0;
            var off = document.createElement('canvas'); off.width = w; off.height = h;
            var octx = off.getContext('2d');
            var img = octx.createImageData(w, h);
            for (var px = 0; px < w * h; px++) {
              img.data[px * 4] = data[px * 4];
              img.data[px * 4 + 1] = data[px * 4 + 1];
              img.data[px * 4 + 2] = data[px * 4 + 2];
              img.data[px * 4 + 3] = data[px * 4 + 3] == null ? 255 : data[px * 4 + 3];
            }
            octx.putImageData(img, 0, 0);
            var dx = (b.xmin + x0 * def.pixelSizeM * scale - pNW[0]) / tileWidthM * 256;
            var dy = (pNW[1] - (b.ymax - y0 * def.pixelSizeM * scale)) / Math.abs(pNW[1] - pSE[1]) * 256;
            var dw = w * def.pixelSizeM * scale / tileWidthM * 256;
            var dh = h * def.pixelSizeM * scale / Math.abs(pNW[1] - pSE[1]) * 256;
            ctx.drawImage(off, dx, dy, dw, dh);
            done(null, tile);
          });
        }).catch(function () { done(null, tile); });
        return tile;
      }
    });
    state.layer = new CogLayer({ pane: 'pane' + def.pane, opacity: def.opacity == null ? 1 : def.opacity, maxZoom: 22, attribution: def.attribution || '' });
    state.data = { cog: true };
  }
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script'); s.src = src; s.onload = resolve; s.onerror = reject; document.head.appendChild(s);
    });
  }

  function refreshAll() {
    var zoom = map.getZoom();
    states.forEach(function (state) {
      var def = state.def;
      var shouldShow = state.checked && zoom >= (def.minZoom || 0) && (def.maxZoom == null || zoom <= def.maxZoom) && (!!def.url || !!def.fgbUrl);
      if (state.noteEl && !state.loading && !state.error) {
        state.noteEl.textContent = state.checked && zoom < (def.minZoom || 0) ? '（zoom' + def.minZoom + '以上で表示）' : '';
        state.noteEl.className = 'layer-note';
      }
      if (shouldShow && !state.data && !state.loading && !state.error) loadLayer(state);
      if (state.layer) {
        if (shouldShow && !map.hasLayer(state.layer)) state.layer.addTo(map);
        if (!shouldShow && map.hasLayer(state.layer)) map.removeLayer(state.layer);
      }
      refreshLabels(state, zoom, shouldShow);
    });
    updateZoomHint(zoom);
  }

  function updateZoomHint(zoom) {
    var waiting = [];
    states.forEach(function (s) { if (s.checked && zoom < (s.def.minZoom || 0)) waiting.push(s.def.minZoom); });
    var hint = document.getElementById('zoomHint');
    if (!waiting.length) { hint.hidden = true; return; }
    hint.hidden = false;
    hint.textContent = '拡大すると、縮尺に応じてレイヤが表示されます（次のレイヤは zoom' + Math.min.apply(null, waiting) + ' から）';
  }

  /* ---- シンボル解決 ---- */
  function resolveColor(c, props) {
    if (!c) return null;
    if (typeof c === 'string') return c;
    if (c.dataColor) {
      var v = props ? props[c.dataColor.field] : null;
      return (v != null && c.dataColor.map[String(v)]) || c.dataColor.default || '#000000';
    }
    return '#000000';
  }
  function symbolFor(def, props, zoom) {
    var r = def.renderer || { type: 'single', symbol: {} };
    if (r.type === 'categorized') {
      var v = props ? props[r.field] : null;
      for (var i = 0; i < (r.categories || []).length; i++) {
        if (String(r.categories[i].value) === String(v)) return r.categories[i].symbol;
      }
      return r.defaultSymbol || null;
    }
    if (r.type === 'rule') {
      var rules = r.rules || [];
      for (var j = 0; j < rules.length; j++) {
        if (zoom != null && rules[j].minZoom != null && zoom < rules[j].minZoom) continue;
        if (zoom != null && rules[j].maxZoom != null && zoom > rules[j].maxZoom) continue;
        if (evalWhen(rules[j].when, props)) return rules[j].symbol;
      }
      return null;
    }
    return r.symbol;
  }
  function evalWhen(when, props) {
    if (!when) return true;
    if (when.else) return true;
    if (when.all) return when.all.every(function (w) { return evalWhen(w, props); });
    if (when.any) return when.any.some(function (w) { return evalWhen(w, props); });
    if (when.not) return !evalWhen(when.not, props);
    var v = props ? props[when.field] : null;
    var op = when.op || '=';
    if (op === 'in') return (when.value || []).some(function (x) { return String(x) === String(v); });
    if (op === 'not in') return !(when.value || []).some(function (x) { return String(x) === String(v); });
    if (op === 'is null') return v == null || v === '';
    if (op === 'is not null') return v != null && v !== '';
    if (op === 'like' || op === 'ilike') {
      var pat = String(when.value).replace(/%/g, '.*').replace(/_/g, '.');
      return new RegExp('^' + pat + '$', op === 'ilike' ? 'i' : '').test(String(v == null ? '' : v));
    }
    if (op === 'regexp') return new RegExp(String(when.value)).test(String(v == null ? '' : v));
    if (op === '!=') return String(v) !== String(when.value);
    if (op === '>') return Number(v) > Number(when.value);
    if (op === '>=') return Number(v) >= Number(when.value);
    if (op === '<') return Number(v) < Number(when.value);
    if (op === '<=') return Number(v) <= Number(when.value);
    return String(v) === String(when.value);
  }
  function symbolsOf(sym) {
    if (!sym) return [];
    return sym.symbols ? sym.symbols : [sym];
  }
  function lineStyle(sym, props, zoom) {
    var ppm = pxPerMeter(zoom);
    /* QGISの0.1〜0.15MMは0.38〜0.57pxで画面では見えないため、線がある場合は最小1pxにする（weightPx 0は輪郭なしのまま） */
    var weight = sym.weightM != null ? clamp(sym.weightM * ppm, 1, 40) : (sym.weightPx > 0 ? Math.max(1, sym.weightPx) : 0);
    var style = {
      color: resolveColor(sym.color, props) || '#000000',
      weight: weight,
      opacity: sym.opacity == null ? 1 : sym.opacity,
      lineCap: sym.cap || 'square', lineJoin: sym.join || 'bevel'
    };
    if (sym.dash && sym.dash.length) {
      var scale = sym.dashUnit === 'm' ? ppm : 1;
      style.dashArray = sym.dash.map(function (d) { return Math.max(0.5, d * scale); }).join(' ');
    }
    return style;
  }
  function fillStyle(sym, props, zoom) {
    var s = lineStyle(sym, props, zoom);
    s.fillColor = resolveColor(sym.fillColor, props) || 'transparent';
    s.fillOpacity = sym.fillOpacity == null ? 0.5 : sym.fillOpacity;
    if (!sym.color) { s.color = s.fillColor; s.weight = 0; }
    return s;
  }

  /* ---- レイヤ構築 ---- */
  function buildLayer(state) {
    var def = state.def, zoom = map.getZoom();
    var group = L.layerGroup();
    var renderer = L.canvas({ pane: 'pane' + def.pane, padding: 0.5 });
    var features = (state.data && state.data.features) || [];
    /* シンボルレイヤごとに描く（下から順） */
    var maxSym = 1;
    features.forEach(function (f) { maxSym = Math.max(maxSym, symbolsOf(symbolFor(def, f.properties, map.getZoom())).length); });
    for (var si = 0; si < maxSym; si++) {
      (function (idx) {
        var gj = L.geoJSON(state.data, {
          pane: 'pane' + def.pane, renderer: renderer,
          filter: function (f) {
            var syms = symbolsOf(symbolFor(def, f.properties, map.getZoom()));
            if (!syms[idx]) return false;
            var k = syms[idx].kind;
            return k === 'line' || k === 'fill';
          },
          style: function (f) {
            var sym = symbolsOf(symbolFor(def, f.properties, map.getZoom()))[idx];
            var s = sym.kind === 'fill' ? fillStyle(sym, f.properties, map.getZoom()) : lineStyle(sym, f.properties, map.getZoom());
            s.renderer = renderer;
            return s;
          },
          onEachFeature: function (f, layer) {
            layer.on('click', function () { showAttrs(def, f.properties); });
          }
        });
        group.addLayer(gj);
      })(si);
    }
    /* マーカー・矢印は表示範囲で再描画 */
    var markerGroup = L.layerGroup(); group.addLayer(markerGroup);
    state._markerGroup = markerGroup;
    drawMarkers(state);
    return group;
  }

  function drawMarkers(state) {
    if (!state._markerGroup || !state.data) return;
    var def = state.def, zoom = map.getZoom(), bounds = map.getBounds().pad(0.2);
    state._markerGroup.clearLayers();
    if (!state.checked || zoom < (def.minZoom || 0)) return;
    var renderer = L.canvas({ pane: 'pane' + def.pane, padding: 0.5 });
    (state.data.features || []).forEach(function (f) {
      var sym = symbolFor(def, f.properties, map.getZoom());
      if (!sym || !f.geometry) return;
      symbolsOf(sym).forEach(function (s) {
        /* 注記カテゴリ等、QGISで透明（opacity≒0）の記号は描かない（文字だけ表示） */
        if (s.kind === 'marker' && f.geometry.type === 'Point' && !(s.opacity != null && s.opacity < 0.01)) {
          var ll = [f.geometry.coordinates[1], f.geometry.coordinates[0]];
          if (!bounds.contains(ll)) return;
          var m = L.marker(ll, { pane: 'pane' + def.pane, icon: markerIcon(s, f.properties, zoom), keyboard: false });
          m.on('click', function () { showAttrs(def, f.properties); });
          state._markerGroup.addLayer(m);
        }
        if ((s.kind === 'markerline' || s.kind === 'hashline') && (f.geometry.type === 'LineString' || f.geometry.type === 'MultiLineString')) {
          drawMarkerLine(state, f, s, zoom, bounds, renderer);
        }
        if (s.arrow && (f.geometry.type === 'LineString' || f.geometry.type === 'MultiLineString')) {
          var lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
          lines.forEach(function (coords) {
            if (coords.length < 2) return;
            var end = coords[coords.length - 1], prev = coords[coords.length - 2];
            var tip = [end[1], end[0]];
            if (!bounds.contains(tip)) return;
            var poly = arrowPolygon(map, prev, end, s.arrow, zoom);
            if (poly) state._markerGroup.addLayer(L.polygon(poly, { pane: 'pane' + def.pane, renderer: renderer, color: resolveColor(s.arrow.color, f.properties), weight: 1, fillColor: resolveColor(s.arrow.color, f.properties), fillOpacity: 1 }));
          });
        }
      });
    });
  }

  function drawMarkerLine(state, f, s, zoom, bounds, renderer) {
    var def = state.def;
    var lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
    var ppm = pxPerMeter(zoom);
    var intervalPx = s.intervalM != null ? Math.max(6, s.intervalM * ppm) : (s.intervalPx || 20);
    lines.forEach(function (coords) {
      var pts = coords.map(function (co) { return map.latLngToContainerPoint([co[1], co[0]]); });
      var total = 0, segs = [];
      for (var i = 1; i < pts.length; i++) { var d = Math.hypot(pts[i].x - pts[i-1].x, pts[i].y - pts[i-1].y); segs.push(d); total += d; }
      if (!total) return;
      var count = 0;
      for (var dist = intervalPx / 2; dist < total && count < 200; dist += intervalPx, count++) {
        var acc = 0, idx = 0;
        while (idx < segs.length && acc + segs[idx] < dist) { acc += segs[idx]; idx++; }
        if (idx >= segs.length) break;
        var t = segs[idx] ? (dist - acc) / segs[idx] : 0;
        var x = pts[idx].x + (pts[idx+1].x - pts[idx].x) * t;
        var y = pts[idx].y + (pts[idx+1].y - pts[idx].y) * t;
        var ang = Math.atan2(pts[idx+1].y - pts[idx].y, pts[idx+1].x - pts[idx].x) * 180 / Math.PI;
        var ll = map.containerPointToLatLng([x, y]);
        if (!bounds.contains(ll)) continue;
        if (s.kind === 'hashline') {
          var half = (s.hashLengthM != null ? s.hashLengthM * ppm : 10) / 2;
          var rad = (ang + 90) * Math.PI / 180;
          var p1 = map.containerPointToLatLng([x - Math.cos(rad) * half, y - Math.sin(rad) * half]);
          var p2 = map.containerPointToLatLng([x + Math.cos(rad) * half, y + Math.sin(rad) * half]);
          state._markerGroup.addLayer(L.polyline([p1, p2], { pane: 'pane' + def.pane, renderer: renderer, color: resolveColor((s.marker || {}).color, f.properties) || '#888', weight: (s.marker || {}).weightPx || 1 }));
        } else if (s.marker && !(s.marker.opacity != null && s.marker.opacity < 0.01)) {
          var mk = Object.assign({}, s.marker);
          var icon = markerIcon(mk, f.properties, zoom);
          /* 線方向に回転 */
          icon.options.html = icon.options.html.replace('transform:rotate(', 'transform:rotate(' + (ang + (mk.angle || 0)) + 'deg) rotate(');
          state._markerGroup.addLayer(L.marker(ll, { pane: 'pane' + def.pane, icon: icon, keyboard: false, interactive: false }));
        }
      }
    });
  }
  function arrowPolygon(mapObj, prev, end, arrow, zoom) {
    var ppm = pxPerMeter(zoom);
    var sizePx = arrow.sizeM != null ? clamp(arrow.sizeM * ppm, 8, 90) : (arrow.sizePx || 10);
    var tipPt = mapObj.latLngToContainerPoint([end[1], end[0]]);
    var prevPt = mapObj.latLngToContainerPoint([prev[1], prev[0]]);
    var dx = tipPt.x - prevPt.x, dy = tipPt.y - prevPt.y;
    var len = Math.hypot(dx, dy); if (!len) return null;
    dx /= len; dy /= len;
    var h = sizePx * 0.8, w = sizePx * 0.4;
    var bx = tipPt.x - dx * h, by = tipPt.y - dy * h;
    var pts = [[tipPt.x, tipPt.y], [bx - dy * w, by + dx * w], [bx + dy * w, by - dx * w]];
    return pts.map(function (p) { var ll = mapObj.containerPointToLatLng(p); return [ll.lat, ll.lng]; });
  }

  function markerIcon(sym, props, zoom) {
    var ppm = pxPerMeter(zoom);
    var size = sym.sizeM != null ? clamp(sym.sizeM * ppm, 10, 90) : (sym.sizePx || 14);
    /* SVGマーカーはviewBoxの縦横比を保つ（QGIS sizeは幅、高さは比率換算） */
    var height = size;
    if (sym.shape === 'svg' && sym.svg) {
      var vb = /viewBox="([\d.\-]+) ([\d.\-]+) ([\d.\-]+) ([\d.\-]+)"/.exec(sym.svg);
      if (vb && Number(vb[3]) > 0) height = size * Number(vb[4]) / Number(vb[3]);
    }
    var html = markerSvg(sym, props, size, height);
    var inner = '';
    if (sym.innerText) {
      var t = evalText(sym.innerText, props);
      if (t) inner = '<span class="mh-letter" style="font-size:' + Math.max(8, size * 0.55) + 'px;color:' + esc(resolveColor(sym.innerColor || sym.color, props) || '#000') + '">' + esc(t) + '</span>';
    }
    /* 回転式「-90- 回転角度」等: rotationOffset + rotationSign×値（QGIS角度は時計回り、CSS rotateも時計回り） */
    var rot = 0;
    if (sym.rotationField && props && props[sym.rotationField] != null) rot = (sym.rotationOffset || 0) + (sym.rotationSign == null ? -1 : sym.rotationSign) * Number(props[sym.rotationField]);
    /* アンカー: QGIS horizontal 0左/1中央/2右、vertical 0上/1中央/2下。回転中心もアンカー位置 */
    var ah = 1, av = 1;
    if (Array.isArray(sym.anchor)) { ah = sym.anchor[0]; av = sym.anchor[1]; }
    else if (sym.anchor && typeof sym.anchor === 'object') { ah = sym.anchor.h; av = sym.anchor.v; }
    else if (sym.anchorX != null || sym.anchorY != null) { ah = sym.anchorX; av = sym.anchorY; }
    if (ah == null) ah = 1;
    if (av == null) av = 1;
    var ax = size * ah / 2, ay = height * av / 2;
    return L.divIcon({ className: 'sym-icon', html: '<div class="sym-wrap" style="width:' + size + 'px;height:' + height + 'px;transform:rotate(' + rot + 'deg);transform-origin:' + ax + 'px ' + ay + 'px' + (sym.opacity != null && sym.opacity < 1 ? ';opacity:' + sym.opacity : '') + '">' + html + inner + '</div>', iconSize: [size, height], iconAnchor: [ax, ay] });
  }
  function evalText(expr, props) {
    if (!expr) return '';
    if (typeof expr === 'string' && expr.charAt(0) !== '=') return expr;
    return '';
  }

  function markerSvg(sym, props, size, height) {
    var fill = resolveColor(sym.fillColor, props) || 'none';
    var stroke = resolveColor(sym.color, props) || 'none';
    var w = sym.weightPx || 1.5;
    var c = size / 2, r = size / 2 - w;
    var shape = sym.shape || 'circle';
    var inner = '';
    if (shape === 'circle') inner = '<circle cx="' + c + '" cy="' + c + '" r="' + r + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'ellipse') inner = '<ellipse cx="' + c + '" cy="' + c + '" rx="' + r + '" ry="' + (r * 0.8) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'square') inner = '<rect x="' + (c - r) + '" y="' + (c - r) + '" width="' + (2 * r) + '" height="' + (2 * r) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'diamond') inner = '<polygon points="' + polyPoints(c, r, 4, -90) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'pentagon') inner = '<polygon points="' + polyPoints(c, r, 5, -90) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'decagon') inner = '<polygon points="' + polyPoints(c, r, 10, -90) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'triangle') inner = '<polygon points="' + polyPoints(c, r, 3, -90) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'cross') inner = '<path d="M' + (c - r) + ' ' + c + 'H' + (c + r) + 'M' + c + ' ' + (c - r) + 'V' + (c + r) + '" stroke="' + stroke + '" stroke-width="' + w + '" fill="none"/>';
    else if (shape === 'x') inner = '<path d="M' + (c - r) + ' ' + (c - r) + 'L' + (c + r) + ' ' + (c + r) + 'M' + (c + r) + ' ' + (c - r) + 'L' + (c - r) + ' ' + (c + r) + '" stroke="' + stroke + '" stroke-width="' + w + '" fill="none"/>';
    else if (shape === 'line') inner = '<path d="M' + (c - r) + ' ' + c + 'H' + (c + r) + '" stroke="' + stroke + '" stroke-width="' + Math.max(w, size * 0.18) + '"/>';
    else if (shape === 'star') inner = '<polygon points="' + starPoints(c, r) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'svg' && sym.svg) { var vb2 = /viewBox="([\d.\-]+) ([\d.\-]+) ([\d.\-]+) ([\d.\-]+)"/.exec(sym.svg); var hh = height || (vb2 && Number(vb2[3]) > 0 ? size * Number(vb2[4]) / Number(vb2[3]) : size); return sym.svg.replace('<svg', '<svg width="' + size + '" height="' + hh + '"'); }
    else if (shape === 'font') inner = '<text x="' + c + '" y="' + (c + size * 0.35) + '" text-anchor="middle" font-size="' + (size * 0.9) + '" fill="' + fill + '">' + esc(sym.innerText || '') + '</text>';
    else if (sym.svgDataUri) return '<img src="' + sym.svgDataUri + '" width="' + size + '" height="' + size + '" alt="">';
    else if (shape === 'semi_circle') inner = '<path d="M' + (c - r) + ' ' + c + ' A' + r + ' ' + r + ' 0 0 1 ' + (c + r) + ' ' + c + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'half_square') inner = '<rect x="' + c + '" y="' + (c - r) + '" width="' + r + '" height="' + (2 * r) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'cross2') inner = '<rect x="' + (c - r) + '" y="' + (c - r) + '" width="' + (2 * r) + '" height="' + (2 * r) + '" fill="none" stroke="' + stroke + '" stroke-width="' + w + '"/><path d="M' + (c - r) + ' ' + (c - r) + 'L' + (c + r) + ' ' + (c + r) + 'M' + (c + r) + ' ' + (c - r) + 'L' + (c - r) + ' ' + (c + r) + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'arrowhead') inner = '<polygon points="' + c + ',' + (c - r) + ' ' + (c + r) + ',' + (c + r) + ' ' + c + ',' + (c + r * 0.4) + ' ' + (c - r) + ',' + (c + r) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else if (shape === 'third_arc' || shape === 'quarter_arc') inner = '<path d="M' + c + ' ' + (c - r) + ' A' + r + ' ' + r + ' 0 0 1 ' + (c + r) + ' ' + c + '" fill="none" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    else inner = '<circle cx="' + c + '" cy="' + c + '" r="' + r + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + w + '"/>';
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '">' + inner + '</svg>';
  }
  function polyPoints(c, r, n, startDeg) {
    var pts = [];
    for (var i = 0; i < n; i++) {
      var a = (startDeg + i * 360 / n) * Math.PI / 180;
      pts.push((c + r * Math.cos(a)).toFixed(1) + ',' + (c + r * Math.sin(a)).toFixed(1));
    }
    return pts.join(' ');
  }
  function starPoints(c, r) {
    var pts = [];
    for (var i = 0; i < 10; i++) {
      var a = (-90 + i * 36) * Math.PI / 180, rr = i % 2 ? r * 0.45 : r;
      pts.push((c + rr * Math.cos(a)).toFixed(1) + ',' + (c + rr * Math.sin(a)).toFixed(1));
    }
    return pts.join(' ');
  }

  /* ---- ラベル ---- */
  function refreshLabels(state, zoom, shouldShow) {
    var def = state.def;
    if (!def.label || !state.data) return;
    var labelMin = def.label.minZoom != null ? def.label.minZoom : (def.isAnnotation || def.isLeader ? 19 : def.minZoom || 0);
    var show = shouldShow && zoom >= labelMin && (def.label.maxZoom == null || zoom <= def.label.maxZoom) && def.label.opacity !== 0;
    if (!show) {
      if (state.labelLayer && map.hasLayer(state.labelLayer)) map.removeLayer(state.labelLayer);
      return;
    }
    if (!state.labelLayer) { state.labelLayer = L.layerGroup(); }
    if (!map.hasLayer(state.labelLayer)) state.labelLayer.addTo(map);
    drawLabels(state, zoom);
  }
  function drawLabels(state, zoom) {
    var def = state.def, lab = def.label;
    state.labelLayer.clearLayers();
    var bounds = map.getBounds().pad(0.1);
    var ppm = pxPerMeter(zoom);
    var fontPx = lab.sizeM != null ? clamp(lab.sizeM * ppm, 8, 60) : (lab.sizePx || 11);
    var placed = [];
    /* QGISで重なり許可（AllowOverlapAtNoCost等）の注記は衝突回避で間引かない。
       市道路線注記はこれに該当し、zoom19未満でも全て表示する */
    var collide = zoom < 19 && !(lab.overlap && lab.overlap.indexOf('AllowOverlap') === 0);
    (state.data.features || []).forEach(function (f) {
      try {
      if (!f.geometry) return;
      var text = labelText(lab, f.properties);
      if (text == null || text === '') return;
      var ll = labelPoint(f.geometry);
      if (!ll || !bounds.contains(ll)) return;
      var pt = map.latLngToContainerPoint(ll);
      var fpx = fontPx;
      if (lab.sizeExpression) {
        var m = /文字サイズ/.test(lab.sizeExpression) && f.properties['文字サイズ'];
        if (m) {
          var base = parseFloat(String(m).split(':')[0]);
          var factor = /\*\s*([0-9.]+)\s*$/.test(lab.sizeExpression) ? parseFloat(RegExp.$1) : 1;
          if (base > 0) fpx = clamp(base * factor * ppm, 8, 60);
        }
      }
      var wEst = String(text).length * fpx * 0.6, hEst = fpx * 1.2;
      if (collide) {
        for (var i = 0; i < placed.length; i++) {
          var p = placed[i];
          if (Math.abs(p.x - pt.x) < (p.w + wEst) / 2 && Math.abs(p.y - pt.y) < (p.h + hEst) / 2) return;
        }
        placed.push({ x: pt.x, y: pt.y, w: wEst, h: hEst });
      }
      var rot = 0;
      if (lab.rotationField && f.properties[lab.rotationField] != null) rot = (lab.rotationSign == null ? -1 : lab.rotationSign) * Number(f.properties[lab.rotationField]);
      var anchor = quadAnchor(lab.quadOffset);
      var bold = lab.bold ? 'font-weight:700;' : '';
      var icon = L.divIcon({ className: 'label-icon', html: '<span class="map-label" style="font-size:' + fpx + 'px;' + bold + 'color:' + esc(lab.color || '#323232') + ';transform:translate(' + anchor.x + ',' + anchor.y + ') rotate(' + rot + 'deg)">' + esc(text).replace(/\\n/g, '<br>') + '</span>', iconSize: [0, 0], iconAnchor: [0, 0] });
      state.labelLayer.addLayer(L.marker(ll, { pane: 'pane' + def.pane, icon: icon, keyboard: false, interactive: false }));
      } catch (e) { /* 1地物の異常で注記全体・他レイヤの描画を止めない */ }
    });
  }
  function labelText(lab, props) {
    if (lab.expression) {
      var e = lab.expression.trim();
      var rm = e.match(/^round\(\s*"([^"]+)"\s*\/\s*([0-9.]+)\s*,\s*([0-9]+)\)$/);
      if (rm) { var v = Number(props[rm[1]]); return isNaN(v) ? null : (v / Number(rm[2])).toFixed(Number(rm[3])); }
      if (e.indexOf('||') >= 0) {
        return e.split('||').map(function (part) {
          part = part.trim();
          var fm = part.match(/^"([^"]+)"$/);
          if (fm) return props[fm[1]] == null ? '' : String(props[fm[1]]);
          var sm = part.match(/^'([^']*)'$/);
          if (sm) return sm[1];
          return '';
        }).join('');
      }
      var single = e.match(/^"([^"]+)"$/);
      if (single) return props[single[1]];
    }
    return lab.field ? props[lab.field] : null;
  }
  function labelPoint(geom) {
    if (geom.type === 'Point') return [geom.coordinates[1], geom.coordinates[0]];
    var coords = [];
    (function collect(c) {
      if (typeof c[0] === 'number') coords.push(c);
      else c.forEach(collect);
    })(geom.coordinates);
    if (!coords.length) return null;
    var sx = 0, sy = 0;
    coords.forEach(function (c) { sx += c[0]; sy += c[1]; });
    return [sy / coords.length, sx / coords.length];
  }
  function quadAnchor(q) {
    /* QGIS quadOffset: 0左上 1上 2右上 3左 4中心 5右 6左下 7下 8右下 */
    var mapQ = { 0: ['-100%', '-100%'], 1: ['-50%', '-100%'], 2: ['0%', '-100%'], 3: ['-100%', '-50%'], 4: ['-50%', '-50%'], 5: ['0%', '-50%'], 6: ['-100%', '0%'], 7: ['-50%', '0%'], 8: ['0%', '0%'] };
    var a = mapQ[q == null ? 4 : q] || mapQ[4];
    return { x: a[0], y: a[1] };
  }

  /* ---- 属性パネル ---- */
  function showAttrs(def, props) {
    var panel = document.getElementById('attrPanel');
    document.getElementById('attrTitle').textContent = def.name + ' の属性';
    var rows = Object.keys(props || {}).map(function (k) {
      return '<tr><th>' + esc(k) + '</th><td>' + esc(props[k]) + '</td></tr>';
    }).join('');
    document.getElementById('attrBody').innerHTML = '<table>' + rows + '</table>';
    panel.hidden = false;
  }
  document.getElementById('attrClose').addEventListener('click', function () { document.getElementById('attrPanel').hidden = true; });
  document.getElementById('panelToggle').addEventListener('click', function () { document.body.classList.toggle('panel-closed'); });
  if (window.innerWidth <= 768) document.body.classList.add('panel-closed');

  map.on('moveend zoomend', function () {
    refreshAll();
    states.forEach(function (s) {
      if (s._fgbBounds && s.checked && !s.loading && !s._fgbBounds.contains(map.getBounds())) {
        /* 読み込み中は再投入しない。旧データは捨てず、新範囲が読めるまで注記等を表示し続ける */
        loadLayer(s);
      }
    });
    states.forEach(function (s) { if (s.data) drawMarkers(s); });
  });
  refreshAll();

  /* ---- ツリー・凡例 ---- */
  function buildTree(cfg, states, basemapStates, onChange) {
    var root = document.getElementById('layerTree');
    function layerRow(def) {
      var state = states.get(def.id);
      var label = document.createElement('label'); label.className = 'layer-row';
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = state.checked;
      var note = document.createElement('span'); note.className = 'layer-note';
      state.noteEl = note; state.checkbox = cb;
      cb.addEventListener('change', function () { state.checked = cb.checked; state.error = false; onChange(); });
      label.appendChild(cb); label.appendChild(document.createTextNode(' ' + def.name)); label.appendChild(note);
      return label;
    }
    function renderNode(node) {
      if (node.layer) {
        var def = (cfg.layers || []).find(function (l) { return l.id === node.layer; });
        return def ? layerRow(def) : document.createElement('span');
      }
      if (node.group) {
        var wrap = document.createElement('div'); wrap.className = 'group';
        var head = document.createElement('div'); head.className = 'group-head';
        var toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'group-toggle';
        var expanded = node.expanded !== false;
        toggle.textContent = expanded ? '▼' : '▶';
        var gcb = document.createElement('input'); gcb.type = 'checkbox'; gcb.checked = true;
        var glabel = document.createElement('label'); glabel.textContent = node.group;
        var children = document.createElement('div'); children.className = 'group-children';
        if (!expanded) children.hidden = true;
        (node.children || []).forEach(function (ch) { children.appendChild(renderNode(ch)); });
        toggle.addEventListener('click', function () { children.hidden = !children.hidden; toggle.textContent = children.hidden ? '▶' : '▼'; });
        gcb.addEventListener('change', function () {
          children.querySelectorAll('input[type=checkbox]').forEach(function (cb) {
            if (cb.checked !== gcb.checked) { cb.checked = gcb.checked; cb.dispatchEvent(new Event('change')); }
          });
        });
        head.appendChild(toggle); head.appendChild(gcb); head.appendChild(glabel);
        wrap.appendChild(head); wrap.appendChild(children);
        return wrap;
      }
      return document.createElement('span');
    }
    (cfg.tree || []).forEach(function (node) { root.appendChild(renderNode(node)); });
    /* 背景地図 */
    var bgWrap = document.createElement('div'); bgWrap.className = 'group';
    bgWrap.innerHTML = '<div class="group-head"><label>背景地図</label></div>';
    var bgChildren = document.createElement('div'); bgChildren.className = 'group-children';
    basemapStates.forEach(function (st) {
      var label = document.createElement('label'); label.className = 'layer-row';
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = st.checked;
      cb.addEventListener('change', function () {
        st.checked = cb.checked;
        if (cb.checked) st.layer.addTo(map); else map.removeLayer(st.layer);
      });
      label.appendChild(cb); label.appendChild(document.createTextNode(' ' + st.def.name));
      bgChildren.appendChild(label);
    });
    bgWrap.appendChild(bgChildren);
    root.appendChild(bgWrap);
  }

  function legendSymbolHtml(sym) {
    if (!sym) return '';
    var syms = symbolsOf(sym);
    return syms.map(function (s) {
      if (s.kind === 'marker') return (s.opacity != null && s.opacity < 0.01) ? '<span class="legend-sym"></span>' : '<span class="legend-sym">' + markerSvg(s, {}, 22) + '</span>';
      if (s.kind === 'fill') {
        var fill = resolveColor(s.fillColor, {}) || 'transparent';
        var stroke = resolveColor(s.color, {}) || fill;
        return '<span class="legend-sym"><svg width="40" height="16"><rect x="2" y="2" width="36" height="12" fill="' + fill + '" fill-opacity="' + (s.fillOpacity == null ? 0.5 : s.fillOpacity) + '" stroke="' + stroke + '" stroke-width="1.5"' + (s.dash ? ' stroke-dasharray="' + s.dash.join(' ') + '"' : '') + '/></svg></span>';
      }
      var color = resolveColor(s.color, {}) || '#000';
      var dash = s.dash ? ' stroke-dasharray="' + s.dash.map(function (d) { return Math.max(1, d * 4); }).join(' ') + '"' : '';
      var arrow = s.arrow ? '<polygon points="40,8 30,3 30,13" fill="' + (resolveColor(s.arrow.color, {}) || color) + '"/>' : '';
      return '<span class="legend-sym"><svg width="44" height="16"><line x1="2" y1="8" x2="42" y2="8" stroke="' + color + '" stroke-width="' + clamp(s.weightPx || (s.weightM ? s.weightM * 10 : 2), 1, 8) + '"' + dash + '/>' + arrow + '</svg></span>';
    }).join('');
  }
  function buildLegend(cfg) {
    var el = document.getElementById('legend');
    var items = [];
    (cfg.layers || []).forEach(function (def) {
      var r = def.renderer || {};
      if (def.kind === 'cog') { items.push('<li><span class="legend-sym"></span>' + esc(def.name) + '（航空写真）</li>'); return; }
      if (r.type === 'categorized') {
        items.push('<li><strong>' + esc(def.name) + '</strong></li>');
        (r.categories || []).forEach(function (c) { items.push('<li>' + legendSymbolHtml(c.symbol) + esc(c.label || c.value) + '</li>'); });
        if (r.defaultSymbol) items.push('<li>' + legendSymbolHtml(r.defaultSymbol) + 'その他</li>');
      } else if (r.type === 'rule') {
        items.push('<li><strong>' + esc(def.name) + '</strong></li>');
        (r.rules || []).forEach(function (rule) { items.push('<li>' + legendSymbolHtml(rule.symbol) + esc(rule.label || '') + '</li>'); });
      } else if (r.symbol) {
        items.push('<li>' + legendSymbolHtml(r.symbol) + esc(def.name) + '</li>');
      }
      if (def.label) items.push('<li><span class="legend-sym"><span class="legend-label" style="color:' + esc(def.label.color || '#323232') + '">注記</span></span>' + esc(def.name) + 'の注記</li>');
    });
    el.innerHTML = '<ul class="legend">' + items.join('') + '</ul>';
  }
}
})();
