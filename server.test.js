const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const communityDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sajag-community-test-'));
process.env.SAJAG_DATA_DIR = communityDataDirectory;
const {
  normalizeBipadAlerts,
  normalizeBipadRainfallStations,
  normalizeBipadRiverStations,
  filterFreshBipadRiverStations,
  normalizeRainfallStations,
  normalizeRiverStations,
  normalizeBipadRoadClosures,
  normalizeDorRoadClosures,
  getDorRoadClosures,
  sanitizeCommunityPhoto,
  validateCommunityReport,
  server
} = require('./server');
const { buildFloodAlerts, findNewActiveAlerts } = require('./flood-alerts');

const now = Date.parse('2026-12-18T09:00:00+05:45');

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type);
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  const crcBytes = Buffer.concat([typeBytes, data]);
  let crc = 0xffffffff;
  for (const byte of crcBytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, data.length + 8);
  return chunk;
}

function tinyPngWithText() {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const pixels = zlib.deflateSync(Buffer.from([0, 0, 0, 0, 0]));
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('tEXt', Buffer.from('Comment\0private metadata')),
    pngChunk('IDAT', pixels),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

test('bundled district boundary data covers all 77 named districts', () => {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/nepal-districts.geojson'), 'utf8'));
  assert.equal(data.type, 'FeatureCollection');
  assert.equal(data.features.length, 77);
  assert.equal(new Set(data.features.map((feature) => feature.properties.district)).size, 77);
  assert.ok(data.features.every((feature) =>
    typeof feature.properties.district === 'string' &&
    ['Polygon', 'MultiPolygon'].includes(feature.geometry.type)
  ));
});

test('emergency contacts include the supplied official numbers and source metadata', () => {
  const contacts = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/emergency-contacts.json'), 'utf8'));
  assert.equal(contacts.length, 7);
  assert.deepEqual(contacts.map((contact) => contact.phone), ['100', '101', '102', '103', '1114', '1234', '1115']);
  assert.ok(contacts.every((contact) =>
    typeof contact.id === 'string' &&
    typeof contact.nameEn === 'string' &&
    typeof contact.nameNe === 'string' &&
    typeof contact.category === 'string' &&
    /^https:\/\//.test(contact.sourceUrl) &&
    contact.verificationStatus === 'verified' &&
    /^\d{4}-\d{2}-\d{2}$/.test(contact.lastVerified)
  ));
});

test('hospital directory keeps the supplied records and explicit unknown location fields', () => {
  const hospitals = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/hospitals.json'), 'utf8'));
  assert.equal(hospitals.length, 39);
  assert.ok(hospitals.every((hospital) =>
    typeof hospital.name === 'string' &&
    (hospital.province === null || typeof hospital.province === 'string') &&
    (hospital.district === null || typeof hospital.district === 'string') &&
    typeof hospital.location === 'string' &&
    typeof hospital.phone === 'string' &&
    /^[\d-]+$/.test(hospital.phone) &&
    typeof hospital.source === 'string'
  ));
  assert.equal(hospitals[0].name, 'Bir Hospital');
  assert.equal(hospitals[0].province, null);
  assert.equal(hospitals.at(-1).name, 'Mahakali Hospital');
  assert.equal(hospitals.at(-1).province, 'Sudurpashchim Province');
});

test('health facilities open the hospital list in a separate dialog', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const mainStart = html.indexOf('<main id="home">');
  const hospitalDialog = html.indexOf('<dialog class="emergency-dialog hospital-dialog" id="hospital-dialog"');
  assert.notEqual(hospitalDialog, -1);
  assert.ok(hospitalDialog < mainStart);
  assert.match(html, /<div class="directory-actions">\s*<button[^>]*id="open-emergency-dialog"[\s\S]*?<button[^>]*id="open-hospital-dialog" data-i18n="hospitalNav"/);
  assert.match(html, /id="close-hospital-dialog"/);
  assert.doesNotMatch(html, /href="#hospitals"/);
});

test('community reporting and disaster impact tracking open in separate dialogs', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const mainStart = html.indexOf('<main id="home">');
  const communityDialog = html.indexOf('<dialog class="emergency-dialog community-dialog" id="community-dialog"');
  assert.notEqual(communityDialog, -1);
  assert.ok(communityDialog < mainStart);
  const directoryActions = html.match(/<div class="directory-actions">([\s\S]*?)<\/div>/)?.[1] || '';
  const communityButtonIndex = directoryActions.indexOf('id="open-community-dialog"');
  const impactButtonIndex = directoryActions.indexOf('id="open-impact-dialog"');
  assert.ok(communityButtonIndex >= 0 && impactButtonIndex > communityButtonIndex);
  assert.match(html, /id="reporter-name"/);
  assert.match(html, /id="incident-type"/);
  assert.match(html, /id="report-district"/);
  assert.match(html, /id="report-municipality"/);
  assert.match(html, /id="report-location"/);
  assert.match(html, /id="report-incident-time"/);
  assert.match(html, /id="report-description"/);
  assert.match(html, /id="report-photo"/);
  assert.match(html, /Community reports are not official DHM or BIPAD warnings/);
  const communityDialogEnd = html.indexOf('</dialog>', communityDialog);
  const impactDialog = html.indexOf('<dialog class="emergency-dialog impact-dialog" id="impact-dialog"');
  const impactDialogEnd = html.indexOf('</dialog>', impactDialog);
  assert.ok(communityDialogEnd < impactDialog && impactDialogEnd < mainStart);
  assert.doesNotMatch(html.slice(communityDialog, communityDialogEnd), /impact-tracker-section/);
  assert.match(html.slice(impactDialog, impactDialogEnd), /id="close-impact-dialog"/);
  for (const id of ['impact-case-select', 'impact-damage-grid', 'impact-media-gallery', 'impact-location-gallery', 'impact-timeline']) {
    assert.match(html.slice(impactDialog, impactDialogEnd), new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(html.slice(impactDialog, impactDialogEnd), /impact-locations-map|OpenStreetMap contributors/);
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(app, /impactNoCases:/);
  assert.match(app, /impactNoMedia:/);
});

test('Bhotekoshi case includes sourced Stage 1 timeline and Stage 2 damage reports', () => {
  const tracker = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/disaster-impact-cases.json'), 'utf8'));
  assert.equal(tracker.cases.length, 1);
  const [caseStudy] = tracker.cases;
  assert.equal(caseStudy.id, '2026-rasuwa-bhotekoshi-flash-flood');
  assert.equal(caseStudy.eventDate, '2026-08-26');
  assert.equal(caseStudy.historical, true);
  assert.deepEqual(caseStudy.riverCorridor, ['Bhote Koshi', 'Trishuli', 'Narayani']);
  assert.deepEqual(caseStudy.affectedDistricts, ['Rasuwa', 'Nuwakot', 'Dhading', 'Gorkha', 'Chitwan']);
  assert.equal(caseStudy.timeline.length, 15);
  const eventTimes = caseStudy.timeline.map((update) => Date.parse(update.incidentAt));
  assert.ok(eventTimes.every((time, index) => index === 0 || time >= eventTimes[index - 1]));
  assert.ok(caseStudy.timeline.every((update) =>
    update.verificationStatus === 'verified' &&
    update.source === 'The Kathmandu Post' &&
    update.publishedAt === '2026-08-27' &&
    update.incidentAt.startsWith('2026-08-26T')
  ));
  assert.equal(caseStudy.references.length, 4);
  assert.equal(caseStudy.references.find((reference) => reference.title.startsWith('The Kathmandu Post')).publishedAt, '2026-08-27');
  assert.ok(caseStudy.references.filter((reference) => !reference.publishedAt).length > 0);
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(app, /Flood Origin & Downstream Pathway/);
  assert.match(app, /Illustrative river pathway — not a measured flood boundary/);
  assert.match(app, /WMO\/APFM flood travel-path material \(publication details unverified\)/);
  assert.doesNotMatch(app, /className = 'impact-cover-placeholder'/);
  assert.equal(caseStudy.damage.houses.length, 1);
  assert.equal(caseStudy.damage.roads.length, 2);
  assert.equal(caseStudy.damage.bridges.length, 2);
  assert.equal(caseStudy.damage.schools.length, 1);
  assert.equal(caseStudy.damage.hospitals.length, 1);
  assert.equal(caseStudy.damage.communities.length, 5);
  assert.match(caseStudy.damage.communities[0].description, /1,464/);
  assert.match(caseStudy.damage.communities[1].description, /3,915/);
  assert.match(caseStudy.damage.houses[0].description, /Nuwakot — 3,977/);
  assert.match(caseStudy.damage.schools[0].description, /277 of 414/);
  assert.match(caseStudy.damage.hospitals[0].description, /Syafrubesi Health Post/);
  assert.match(caseStudy.damage.communities[4].description, /472\.67 billion/);
  assert.equal(caseStudy.coverMedia, null);
  assert.equal(caseStudy.gallery.length, 5);
  assert.ok(caseStudy.gallery.every((media) =>
    media.kind === 'image' &&
    media.source === 'The Kathmandu Post' &&
    media.verificationStatus === 'verified' &&
    media.location.includes('exact photo location not specified') &&
    fs.existsSync(path.join(__dirname, media.url))
  ));
  assert.equal(caseStudy.locations.length, 5);
  assert.deepEqual(caseStudy.locations.map((location) => location.label), [
    'Rasuwa Flood Impact area along Timure',
    'Rasuwa Flood Impact area along Syabrubesi',
    'Rasuwa Flood Impact area along Mailung and Trishuli 3A Hydroelectricity',
    'Rasuwa Flood Impact area along Trishuli 3B Hub Substation',
    'Rasuwa Flood Impact area along Trishuli Hydropower Dam'
  ]);
  assert.equal(caseStudy.locations[0].media.length, 2);
  assert.ok(caseStudy.locations.every((location) =>
    !Object.hasOwn(location, 'latitude') &&
    !Object.hasOwn(location, 'longitude') &&
    location.media.every((media) =>
      media.kind === 'image' &&
      media.verificationStatus === 'verified' &&
      media.source === 'NDRRMA, Government of Nepal — Rasuwa–Bhotekoshi Flood 2026 RDNA, September 2026.' &&
      media.sourceUrl === 'https://ndrrma.gov.np/mediafiles/publications/RDNA_2026_for_web_compressed.pdf' &&
      media.publishedAt === '2026-09-10' &&
      !media.location.includes('approximate map pin') &&
      fs.existsSync(path.join(__dirname, media.url))
    )
  ));
  assert.equal(caseStudy.locations.flatMap((location) => location.media).length, 6);
});

test('community report validation rejects spoofed statuses, unsafe locations and missing locations', () => {
  const valid = {
    incidentType: 'flooding',
    district: 'Kathmandu',
    municipality: 'Kathmandu Metropolitan City',
    location: 'Basantapur',
    description: 'Water is entering homes near the square.',
    incidentAt: new Date().toISOString(),
    latitude: null,
    longitude: null,
    status: 'verified'
  };
  const accepted = validateCommunityReport(valid);
  assert.equal(accepted.error, undefined);
  assert.equal(accepted.report.status, 'unverified');
  assert.equal(validateCommunityReport({ ...valid, latitude: 27.7172, longitude: 85.3240 }).error, undefined);
  assert.equal(validateCommunityReport({ ...valid, latitude: 28, longitude: 80 }).error, 'invalid_coordinates');
  assert.equal(validateCommunityReport({ ...valid, location: '', latitude: null, longitude: null }).error, 'invalid_report');
  assert.equal(validateCommunityReport({ ...valid, latitude: 'invalid', longitude: 'invalid' }).error, 'invalid_report');
  assert.equal(validateCommunityReport({ ...valid, website: 'bot.example' }).error, 'spam_detected');
});

test('community photo validation strips JPEG metadata and rejects SVG content', () => {
  const jpegWithExif = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe1, 0x00, 0x06, 0x45, 0x78, 0x69, 0x66,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x01, 0x02, 0xff, 0xd9
  ]);
  const sanitized = sanitizeCommunityPhoto(jpegWithExif.toString('base64'));
  assert.equal(sanitized.contentType, 'image/jpeg');
  assert.equal(sanitized.data.includes(Buffer.from('Exif')), false);
  assert.equal(sanitizeCommunityPhoto(Buffer.from('<svg onload="alert(1)"/>').toString('base64')), null);
  const png = sanitizeCommunityPhoto(tinyPngWithText().toString('base64'));
  assert.equal(png.contentType, 'image/png');
  assert.equal(png.data.includes(Buffer.from('private metadata')), false);
});

test('community reports and validated photos persist across API requests', async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const publicPath of ['/', '/styles.css', '/app.js', '/data/nepal-districts.geojson']) {
    const response = await fetch(`${origin}${publicPath}`);
    assert.equal(response.status, 200, `${publicPath} should remain publicly available`);
  }
  for (const privatePath of [
    '/server.js',
    '/.git/HEAD',
    '/.git/config',
    '/.env',
    '/data/../server.js',
    '/data/%2e%2e/server.js',
    '/media/disaster-impact/../server.js'
  ]) {
    const response = await fetch(`${origin}${privatePath}`);
    assert.equal(response.status, 404, `${privatePath} must not be publicly served`);
  }
  const impactCase = JSON.parse(fs.readFileSync(path.join(__dirname, 'data/disaster-impact-cases.json'), 'utf8')).cases[0];
  const imagePaths = [
    ...impactCase.gallery.map((media) => media.url),
    ...impactCase.locations.flatMap((location) => location.media.map((media) => media.url))
  ];
  assert.equal(imagePaths.length, 11);
  for (const imagePath of imagePaths) {
    const image = await fetch(`${origin}${imagePath}`);
    assert.equal(image.status, 200, `${imagePath} should be publicly available`);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.match(image.headers.get('x-content-type-options'), /nosniff/);
  }
  const png = tinyPngWithText().toString('base64');
  const response = await fetch(`${origin}/api/community-reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reporterName: '',
      incidentType: 'rising-river',
      district: 'Kathmandu',
      municipality: 'Kathmandu Metropolitan City',
      location: 'Basantapur',
      description: 'The river is rising near the community.',
      incidentAt: new Date().toISOString(),
      latitude: null,
      longitude: null,
      photoData: png,
      website: '',
      consent: true
    })
  });
  assert.equal(response.status, 201);
  const submitted = await response.json();
  assert.equal(submitted.report.status, 'unverified');
  assert.equal(submitted.report.photoUrl, `/api/community-reports/${submitted.report.id}/photo`);

  const listed = await fetch(`${origin}/api/community-reports`, { cache: 'no-store' });
  const reports = await listed.json();
  assert.equal(reports.reports.length, 1);
  assert.equal(reports.reports[0].id, submitted.report.id);
  assert.equal(reports.reports[0].status, 'unverified');

  const image = await fetch(`${origin}${submitted.report.photoUrl}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.match(image.headers.get('x-content-type-options'), /nosniff/);
  const reportFile = path.join(communityDataDirectory, 'reports.json');
  const stored = fs.readFileSync(reportFile, 'utf8');
  assert.equal(stored.includes(png), false);
  const storedReport = JSON.parse(stored)[0];
  assert.equal(fs.statSync(reportFile).mode & 0o077, 0);
  assert.equal(fs.statSync(path.join(communityDataDirectory, storedReport.photo.filename)).mode & 0o077, 0);
  await new Promise((resolve) => server.close(resolve));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const restartedOrigin = `http://127.0.0.1:${server.address().port}`;
  const afterRestart = await fetch(`${restartedOrigin}/api/community-reports`);
  assert.equal((await afterRestart.json()).reports[0].id, submitted.report.id);
  await new Promise((resolve) => server.close(resolve));
});

test.after(() => {
  if (server.listening) server.close();
  fs.rmSync(communityDataDirectory, { recursive: true, force: true });
});

function station(overrides = {}) {
  return {
    id: 21,
    name: 'Test gauge',
    river_name: 'Bhotekoshi',
    district: 'Sindhupalchok',
    latitude: 27.95,
    longitude: 85.88,
    waterLevel: { value: '3.2', datetime: '2026-12-18T08:55:00+05:45' },
    warning_level: '3.0',
    danger_level: '4.0',
    ...overrides
  };
}

test('river readings are classified only against fresh published DHM thresholds', () => {
  const rows = normalizeRiverStations({
    data: {
      0: [
        station(),
        station({ id: 22, name: 'High gauge', waterLevel: { value: '4.2', datetime: '2026-12-18T08:55:00+05:45' } }),
        station({ id: 23, name: 'Low gauge', waterLevel: { value: '2.1', datetime: '2026-12-18T08:55:00+05:45' } })
      ]
    }
  }, now);

  assert.deepEqual(rows.map((row) => row.status), ['warning', 'danger', 'below-warning']);
  assert.equal(rows[0].river, 'Bhotekoshi');
  assert.equal(rows[0].district, 'Sindhupalchok');
});

test('DHM gauge catalogue river observations are normalized from the current feed shape', () => {
  const rows = normalizeRiverStations({
    river_watch: [
      station({
        waterLevel: { value: '3.2', datetime: '2026-12-18T08:55:00+05:45' }
      })
    ]
  }, now);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].level, 3.2);
  assert.equal(rows[0].observedAt, '2026-12-18T03:10:00.000Z');
  assert.equal(rows[0].status, 'warning');
});

test('stale or incomplete river readings remain unknown', () => {
  const rows = normalizeRiverStations([
    station({ waterLevel: { value: '3.2', datetime: '2026-12-18T08:00:00+05:45' } }),
    station({ id: 22, waterLevel: { value: '3.2' } }),
    station({ id: 23, warning_level: null }),
    station({ id: 24, warning_level: '4.0', danger_level: '3.0' }),
    station({ id: 25, waterLevel: { value: '3.2', datetime: '2026-12-18T08:55:00' } })
  ], now);

  assert.deepEqual(rows.map((row) => row.status), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
});

test('stations with coordinates outside Nepal are excluded', () => {
  const rows = normalizeRiverStations([station({ latitude: 40, longitude: 10 })], now);
  assert.deepEqual(rows, []);
});

test('rainfall readings require a recent observation timestamp', () => {
  const rows = normalizeRainfallStations({
    data: {
      0: [
        { id: 5, name: 'Rain gauge', latitude: 27.7, longitude: 85.3, value: '12.5', datetime: '2026-12-18T08:55:00+05:45' },
        { id: 6, name: 'Untimed gauge', latitude: 27.8, longitude: 85.4, value: '8.0' }
      ]
    }
  }, now);

  assert.equal(rows[0].current, true);
  assert.equal(rows[0].value, 12.5);
  assert.equal(rows[1].current, false);
});

test('DoR NAVIGATE keeps currently closed open-ended reports regardless of closure age', () => {
  const closures = normalizeDorRoadClosures({
    data: [
      {
        id: 1,
        closure_type: 'CLOSED',
        date_roadblock_start: '2026-12-18 08:55:00',
        date_roadblock_end: null,
        date_roadblock_end_estimated: '2026-12-18 12:00:00',
        road_name: 'Prithvi Highway',
        road_refno: 'NH17',
        location: 'Gajuri',
        district: 'Dhading',
        closure_reason: 'Flooding'
      },
      {
        id: 2,
        closure_type: 'OPEN',
        date_roadblock_start: '2026-12-18 08:55:00',
        road_name: 'Open road'
      },
      {
        id: 3,
        closure_type: 'CLOSED',
        date_roadblock_start: '2026-12-18 08:55:00',
        date_roadblock_end: '2026-12-18 08:59:00',
        road_name: 'Reopened road'
      },
      {
        id: 4,
        closure_type: 'PARTIAL',
        date_roadblock_start: '2026-12-18 08:55:00',
        road_name: 'Partially open road'
      },
      {
        id: 5,
        closure_type: 'CLOSED',
        date_roadblock_start: '2026-12-15 08:50:00',
        road_name: 'Stale report'
      },
      {
        id: 6,
        closure_type: 'CLOSED',
        road_name: 'Untimed report'
      }
    ]
  }, now);

  assert.equal(closures.length, 2);
  assert.deepEqual(closures[0], {
    id: '1',
    roadName: 'Prithvi Highway',
    roadReference: 'NH17',
    location: 'Gajuri',
    district: 'Dhading',
    reason: 'Flooding',
    reportedAt: '2026-12-18T03:10:00.000Z',
    estimatedEnd: '2026-12-18T06:15:00.000Z',
    status: 'closed',
    closureStartedAt: '2026-12-18T03:10:00.000Z'
  });
  assert.deepEqual(closures[1], {
    id: '5',
    roadName: 'Stale report',
    roadReference: '',
    location: '',
    district: '',
    reason: '',
    reportedAt: '2026-12-15T03:05:00.000Z',
    estimatedEnd: null,
    status: 'closed',
    closureStartedAt: '2026-12-15T03:05:00.000Z'
  });
});

test('DoR NAVIGATE rejects malformed closure feeds and never treats an empty feed as roads open', () => {
  assert.throws(() => normalizeDorRoadClosures({ results: [] }, now), /did not contain a data list/);
  assert.deepEqual(normalizeDorRoadClosures({ data: [] }, now), []);
});

test('DoR NAVIGATE retains a currently CLOSED report whose closure started in September', () => {
  const closures = normalizeDorRoadClosures({
    data: [{
      id: '934',
      date_created: '2026-09-27',
      date_roadblock_start: '2026-09-27 04:00:00',
      date_roadblock_end: null,
      road_name: 'Bagmati River - Tikabhairab',
      road_refno: 'NH37',
      district: 'Lalitpur',
      closure_reason: 'Landslide',
      closure_type: 'CLOSED'
    }]
  }, now);

  assert.equal(closures.length, 1);
  assert.equal(closures[0].roadName, 'Bagmati River - Tikabhairab');
  assert.equal(closures[0].reportedAt, '2026-09-26T22:15:00.000Z');
  assert.equal(closures[0].closureStartedAt, '2026-09-26T22:15:00.000Z');
});

test('DoR NAVIGATE accepts unset end-date sentinels and uses the latest report timestamp', () => {
  const closures = normalizeDorRoadClosures({
    data: [
      {
        id: 1,
        closure_type: 'CLOSED',
        date_roadblock_start: '2026-12-10 08:55:00',
        date_created: '2026-12-18 08:55:00',
        date_roadblock_end: '0000-00-00 00:00:00',
        road_name: 'Prithvi Highway'
      },
      {
        id: 2,
        closure_type: 'CLOSED',
        date_roadblock_start: '2026-12-18 08:55:00',
        date_roadblock_end: 'not-a-date',
        road_name: 'Unknown end-date road'
      }
    ]
  }, now);

  assert.equal(closures.length, 1);
  assert.equal(closures[0].id, '1');
  assert.equal(closures[0].reportedAt, '2026-12-18T03:10:00.000Z');
  assert.equal(closures[0].closureStartedAt, '2026-12-10T03:10:00.000Z');
});

test('DoR NAVIGATE parses date-only timestamps as Nepal-local dates', () => {
  const closures = normalizeDorRoadClosures({
    data: [{
      id: 7,
      closure_type: 'CLOSED',
      date_created: '2026-12-18',
      date_roadblock_end: null,
      road_name: 'Date-only report'
    }]
  }, now);

  assert.equal(closures.length, 1);
  assert.equal(closures[0].reportedAt, '2026-12-17T18:15:00.000Z');
});

test('BIPAD highway fallback includes only recent explicit closures', () => {
  const closures = normalizeBipadRoadClosures({
    count: 4,
    results: [
      {
        id: 401,
        title: 'Prithvi Highway',
        roadRefno: 'NH17',
        location: 'Gajuri, Dhading',
        district: 1,
        point: { type: 'Point', coordinates: [84.88, 27.77] },
        status: 'CLOSED',
        closureReason: 'Flooding',
        dateRoadblockStart: '2026-12-18T08:55:00+05:45',
        dateRoadblockEnd: null,
        dateRoadblockEndEstimated: '2026-12-18T12:00:00+05:45'
      },
      {
        id: 402,
        title: 'Open road with landslide note',
        status: 'OPEN',
        closureReason: 'Landslide',
        dateRoadblockStart: '2026-12-18T08:55:00+05:45',
        dateRoadblockEnd: null
      },
      {
        id: 403,
        title: 'Ended closure',
        status: 'CLOSED',
        dateRoadblockStart: '2026-12-18T08:55:00+05:45',
        dateRoadblockEnd: '2026-12-18T08:59:00+05:45'
      },
      {
        id: 404,
        title: 'Still marked closed after recent BIPAD update',
        status: 'CLOSED',
        dateRoadblockStart: '2026-12-10T08:55:00+05:45',
        modifiedOn: '2026-12-18T08:50:00+05:45',
        dateRoadblockEnd: null
      },
      {
        id: 405,
        title: 'Stale closure',
        status: 'CLOSED',
        dateRoadblockStart: '2026-12-10T08:55:00+05:45',
        modifiedOn: '2026-12-10T09:00:00+05:45',
        dateRoadblockEnd: null
      }
    ]
  }, now);

  assert.equal(closures.length, 2);
  assert.deepEqual(closures[0], {
    id: '401',
    roadName: 'Prithvi Highway',
    roadReference: 'NH17',
    location: 'Gajuri, Dhading',
    district: 'Dhading',
    reason: 'Flooding',
    reportedAt: '2026-12-18T03:10:00.000Z',
    estimatedEnd: '2026-12-18T06:15:00.000Z',
    status: 'closed',
    closureStartedAt: '2026-12-18T03:10:00.000Z'
  });
  assert.deepEqual(closures[1], {
    id: '404',
    roadName: 'Still marked closed after recent BIPAD update',
    roadReference: '',
    location: '',
    district: '',
    reason: '',
    reportedAt: '2026-12-18T03:05:00.000Z',
    estimatedEnd: null,
    status: 'closed',
    sourceUpdatedAt: '2026-12-18T03:05:00.000Z',
    closureStartedAt: '2026-12-10T03:10:00.000Z'
  });
  assert.throws(() => normalizeBipadRoadClosures({ count: 0 }, now), /did not contain a road list/);
});

test('road feed prefers valid NAVIGATE responses and falls back to BIPAD on NAVIGATE failure', async () => {
  const requests = [];
  const fallback = await getDorRoadClosures(async (url) => {
    requests.push(url);
    if (url.includes('navigate.dor.gov.np')) throw new Error('NAVIGATE unavailable');
    return {
      results: [{
        id: 501,
        title: 'Arniko Highway',
        location: 'Bhaktapur',
        status: 'CLOSED',
        dateRoadblockStart: '2026-12-18T08:55:00+05:45',
        dateRoadblockEnd: null
      }]
    };
  });
  assert.deepEqual(requests, [
    'https://navigate.dor.gov.np/api/Map_data_api/getRoadClosureMapData',
    'https://bipadportal.gov.np/api/v1/highway/?limit=500&format=json'
  ]);
  assert.equal(fallback.source, 'BIPAD Portal highway (NAVIGATE fallback)');
  assert.equal(fallback.closures.length, 1);

  const emptyNavigateRequests = [];
  const emptyNavigate = await getDorRoadClosures(async (url) => {
    emptyNavigateRequests.push(url);
    if (url.includes('navigate.dor.gov.np')) return { data: [] };
    return { results: [] };
  });
  assert.deepEqual(emptyNavigateRequests, [
    'https://navigate.dor.gov.np/api/Map_data_api/getRoadClosureMapData',
    'https://bipadportal.gov.np/api/v1/highway/?limit=500&format=json'
  ]);
  assert.equal(emptyNavigate.source, 'Department of Roads NAVIGATE');
  assert.deepEqual(emptyNavigate.closures, []);

  const fallbackToBipad = await getDorRoadClosures(async (url) => {
    if (url.includes('navigate.dor.gov.np')) {
      return {
        data: [{
          id: 'old',
          closure_type: 'CLOSED',
          date_roadblock_start: '2026-12-10 08:55:00',
          date_roadblock_end: '2026-12-11 08:55:00',
          road_name: 'Old NAVIGATE record'
        }]
      };
    }
    return {
      results: [{
        id: 502,
        title: 'Current BIPAD record',
        status: 'CLOSED',
        dateRoadblockStart: '2026-12-18T08:55:00+05:45',
        dateRoadblockEnd: null
      }]
    };
  });
  assert.equal(fallbackToBipad.source, 'BIPAD Portal highway (NAVIGATE fallback)');
  assert.equal(fallbackToBipad.closures[0].roadName, 'Current BIPAD record');

  const activeNavigateRequests = [];
  const activeNavigate = await getDorRoadClosures(async (url) => {
    activeNavigateRequests.push(url);
    return {
      data: [{
        id: '934',
        date_created: '2026-09-27',
        date_roadblock_start: '2026-09-27 04:00:00',
        date_roadblock_end: null,
        road_name: 'Bagmati River - Tikabhairab',
        closure_type: 'CLOSED'
      }]
    };
  });
  assert.deepEqual(activeNavigateRequests, [
    'https://navigate.dor.gov.np/api/Map_data_api/getRoadClosureMapData'
  ]);
  assert.equal(activeNavigate.source, 'Department of Roads NAVIGATE');
  assert.equal(activeNavigate.closures[0].closureStartedAt, '2026-09-26T22:15:00.000Z');
});

test('DHM gauge catalogue rainfall observations use latest_observation', () => {
  const rows = normalizeRainfallStations({
    rainfall_watch: [
      {
        id: 5,
        name: 'Rain gauge',
        latitude: 27.7,
        longitude: 85.3,
        latest_observation: {
          value: '12.5',
          datetime: '2026-12-18T08:55:00+05:45'
        }
      }
    ]
  }, now);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].value, 12.5);
  assert.equal(rows[0].observedAt, '2026-12-18T03:10:00.000Z');
  assert.equal(rows[0].current, true);
});

test('rainfall markers use only explicit source classifications and preserve unknown status', () => {
  const rows = normalizeRainfallStations({
    rainfall_watch: [
      {
        id: 1, name: 'Danger gauge', latitude: 27.7, longitude: 85.3,
        latest_observation: { value: 12.5, datetime: '2026-12-18T08:55:00+05:45' },
        averages: [{ status: { danger: true } }]
      },
      {
        id: 2, name: 'Warning gauge', latitude: 27.8, longitude: 85.4,
        latest_observation: { value: 8, datetime: '2026-12-18T08:55:00+05:45' },
        averages: [{ status: { warning: true } }]
      },
      {
        id: 3, name: 'Unclassified gauge', latitude: 27.9, longitude: 85.5,
        latest_observation: { value: 3, datetime: '2026-12-18T08:55:00+05:45' }
      },
      {
        id: 4, name: 'No warning gauge', latitude: 28, longitude: 85.6,
        latest_observation: { value: 3, datetime: '2026-12-18T08:55:00+05:45' },
        status: 'No warning'
      }
    ]
  }, now);

  assert.deepEqual(rows.map((row) => row.status), ['danger', 'warning', 'unknown', 'unknown']);
});

test('BIPAD river readings are classified for any named district, including stale observations', () => {
  const rows = normalizeBipadRiverStations({
    results: [
      {
        id: 501,
        title: 'Trishuli at Bidur',
        district: 'Nuwakot',
        point: { type: 'Point', coordinates: [85.16, 27.90] },
        waterLevel: 4.2,
        warningLevel: 3,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 502,
        title: 'Babai at Gulariya',
        district: 'Bardiya',
        waterLevel: 4.2,
        warningLevel: 3,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 503,
        title: 'Old gauge at Nuwakot',
        district: 'Nuwakot',
        waterLevel: 4.2,
        warningLevel: 3,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:00:00+05:45'
      }
    ]
  }, now);

  assert.equal(rows.length, 3);
  assert.equal(rows[0].district, 'Nuwakot');
  assert.equal(rows[0].status, 'danger');
  assert.equal(rows[0].lat, 27.9);
  assert.equal(rows[0].lon, 85.16);
  assert.equal(rows[1].district, 'Bardiya');
  assert.equal(rows[2].status, 'unknown');
});

test('BIPAD live river feed excludes stale, untimed, and valueless readings', () => {
  const priorityStation = (overrides = {}) => ({
    id: 21,
    title: 'Priority river gauge',
    district: 'Nuwakot',
    point: { type: 'Point', coordinates: [85.16, 27.9] },
    river: 'Trishuli',
    waterLevel: 3.2,
    waterLevelOn: '2026-12-18T08:55:00+05:45',
    ...overrides
  });
  const rows = normalizeBipadRiverStations([
    priorityStation(),
    priorityStation({ id: 22, waterLevelOn: '2026-12-18T08:00:00+05:45' }),
    priorityStation({ id: 23, waterLevelOn: null }),
    priorityStation({ id: 24, waterLevel: null })
  ], now);

  assert.deepEqual(filterFreshBipadRiverStations(rows, now).map((row) => row.id), ['21']);
});

test('BIPAD numeric district IDs are resolved from district boundaries nationwide', () => {
  const rows = normalizeBipadRiverStations({
    results: [
      {
        id: 520,
        title: 'Trishuli gauge station',
        district: 999,
        point: { type: 'Point', coordinates: [85.16, 27.90] },
        waterLevel: 4.2,
        warningLevel: 3,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:55:00+05:45',
        status: 'DANGER LEVEL'
      },
      {
        id: 521,
        title: 'Babai gauge outside focus area',
        district: 70,
        point: { type: 'Point', coordinates: [81.7, 28.35] },
        waterLevel: 4.2,
        warningLevel: 3,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:55:00+05:45',
        status: 'DANGER LEVEL'
      }
    ]
  }, now);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].district, 'Nuwakot');
  assert.equal(rows[0].status, 'danger');
  assert.ok(rows[1].district);
  assert.notEqual(rows[1].district, 'Nuwakot');
});

test('unlocated BIPAD records return empty district data instead of a source failure', () => {
  const record = { id: 700, title: 'Unlocated record', district: 999 };
  assert.deepEqual(normalizeBipadRiverStations([record], now), []);
  assert.deepEqual(normalizeBipadRainfallStations([record], now), []);
});

test('BIPAD-reported status fills missing thresholds only for fresh readings with a numeric level', () => {
  const rows = normalizeBipadRiverStations({
    results: [
      {
        id: 510,
        title: 'Narayani at Devghat',
        district: 'Tanahun',
        waterLevel: 4.7,
        warningLevel: 7.3,
        dangerLevel: null,
        waterLevelOn: '2026-12-18T08:55:00+05:45',
        status: 'BELOW WARNING LEVEL'
      },
      {
        id: 511,
        title: 'Narayani at Devghat old',
        district: 'Tanahun',
        waterLevel: 4.7,
        warningLevel: null,
        dangerLevel: null,
        waterLevelOn: '2026-12-18T08:00:00+05:45',
        status: 'DANGER LEVEL'
      },
      {
        id: 512,
        title: 'Narayani at Devghat missing value',
        district: 'Tanahun',
        waterLevel: null,
        warningLevel: null,
        dangerLevel: null,
        waterLevelOn: '2026-12-18T08:55:00+05:45',
        status: 'DANGER LEVEL'
      }
    ]
  }, now);

  assert.equal(rows[0].status, 'below-warning');
  assert.equal(rows[0].statusSource, 'BIPAD-reported');
  assert.equal(rows[1].status, 'unknown');
  assert.equal(rows[2].status, 'unknown');
});

test('unknown BIPAD stations receive same-river relative comparisons without changing warning status', () => {
  const rows = normalizeBipadRiverStations({
    results: [
      {
        id: 601,
        title: 'Lower gauge with missing thresholds',
        district: 'Nuwakot',
        river: 'Trishuli',
        point: { type: 'Point', coordinates: [85.16, 27.90] },
        waterLevel: 2,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 604,
        title: 'Middle gauge with missing thresholds',
        district: 'Nuwakot',
        river: 'Trishuli',
        point: { type: 'Point', coordinates: [85.15, 27.90] },
        waterLevel: 3.5,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 605,
        title: 'Higher gauge with missing thresholds',
        district: 'Nuwakot',
        river: 'Trishuli',
        point: { type: 'Point', coordinates: [85.14, 27.90] },
        waterLevel: 5,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 602,
        title: 'Lower reference gauge',
        district: 'Nuwakot',
        river: 'Trishuli',
        point: { type: 'Point', coordinates: [85.12, 27.88] },
        waterLevel: 3,
        warningLevel: 2.5,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 606,
        title: 'Upper reference gauge',
        district: 'Nuwakot',
        river: 'Trishuli',
        point: { type: 'Point', coordinates: [85.11, 27.88] },
        waterLevel: 4.2,
        warningLevel: 2.5,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 603,
        title: 'Other river gauge',
        district: 'Nuwakot',
        river: 'Seti',
        point: { type: 'Point', coordinates: [85.14, 27.89] },
        waterLevel: 3,
        warningLevel: 2.5,
        dangerLevel: 4,
        waterLevelOn: '2026-12-18T08:55:00+05:45'
      }
    ]
  }, now);

  assert.equal(rows[0].status, 'unknown');
  assert.deepEqual(rows[0].relativeComparison, { relation: 'lower', peerCount: 2 });
  assert.equal(rows[1].status, 'unknown');
  assert.deepEqual(rows[1].relativeComparison, { relation: 'within', peerCount: 2 });
  assert.equal(rows[2].status, 'unknown');
  assert.deepEqual(rows[2].relativeComparison, { relation: 'higher', peerCount: 2 });
});

test('BIPAD rainfall uses the hourly interval and observed time', () => {
  const rows = normalizeBipadRainfallStations({
    results: [{
      title: 'Rain gauge at Ichchhakamana',
      district: 'Chitwan',
      measuredOn: '2026-12-18T08:55:00+05:45',
      averages: [
        { interval: 1, value: '8.5' },
        { interval: 24, value: '20.0' }
      ]
    }]
  }, now);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].district, 'Chitwan');
  assert.equal(rows[0].value, 8.5);
  assert.equal(rows[0].current, true);
  assert.equal(rows[0].unit, 'mm / 1h');
});

test('BIPAD rainfall alert classification uses only the hourly source status', () => {
  const rows = normalizeBipadRainfallStations({
    results: [{
      title: 'Rain gauge',
      district: 'Chitwan',
      measuredOn: '2026-12-18T08:55:00+05:45',
      averages: [
        { interval: 1, value: '8.5', status: { warning: true } },
        { interval: 24, value: '20.0', status: { danger: true } }
      ]
    }]
  }, now);

  assert.equal(rows[0].status, 'warning');
  assert.equal(rows[0].statusSource, 'BIPAD-reported');
});

test('flood alert builder uses only fresh source data and published river thresholds', () => {
  const at = Date.parse('2026-12-19T10:00:00Z');
  const fresh = new Date(at).toISOString();
  const source = (stations) => ({ generatedAt: fresh, source: 'DHM test source', sourceUrl: 'https://dhm.gov.np/test', stations });
  const snapshot = buildFloodAlerts({
    dhmRiver: source([
      { id: 'warn', name: 'Warning gauge', district: 'Nuwakot', level: 3.2, warningLevel: 3, dangerLevel: 4, observedAt: fresh },
      { id: 'danger', name: 'Danger gauge', district: 'Rasuwa', level: 4.2, warningLevel: 3, dangerLevel: 4, observedAt: fresh },
      { id: 'stale', name: 'Stale gauge', district: 'Nuwakot', level: 5, warningLevel: 3, dangerLevel: 4, observedAt: '2026-12-19T09:00:00Z' },
      { id: 'unknown', name: 'Unknown gauge', district: 'Nuwakot', level: 5, warningLevel: null, dangerLevel: null, observedAt: fresh }
    ]),
    dhmRainfall: source([
      { id: 'rain', name: 'Rain gauge', district: 'Chitwan', value: 12, unit: 'mm', status: 'warning', current: true, observedAt: fresh },
      { id: 'unclassified', name: 'Unclassified rain gauge', district: 'Chitwan', value: 50, unit: 'mm', status: 'unknown', current: true, observedAt: fresh }
    ]),
    bipadRainfall: {
      ...source([
        { id: 'stale-feed-rain', name: 'Stale feed rain gauge', district: 'Chitwan', value: 80, unit: 'mm', status: 'danger', statusSource: 'BIPAD-reported', current: true, observedAt: fresh }
      ]),
      generatedAt: '2026-12-19T09:00:00Z'
    }
  }, at);

  assert.deepEqual(snapshot.activeAlerts.map((alert) => alert.level), ['warning', 'danger', 'warning']);
  assert.deepEqual(snapshot.activeAlerts.map((alert) => alert.sourceKind), ['generated', 'generated', 'generated']);
  assert.equal(snapshot.monitoredCount, 3);
  assert.equal(snapshot.currentLevel, 'danger');
  assert.equal(snapshot.checkedSources.bipadRainfall, false);
});

test('flood alert builder distinguishes BIPAD-reported statuses and verified reports', () => {
  const at = Date.parse('2026-12-19T10:00:00Z');
  const fresh = new Date(at).toISOString();
  const snapshot = buildFloodAlerts({
    bipadRiver: {
      generatedAt: fresh,
      source: 'BIPAD river observations',
      sourceUrl: 'https://bipadportal.gov.np/api/v1/river-stations/',
      stations: [{
        id: 'bipad-river',
        name: 'BIPAD gauge',
        district: 'Bardiya',
        level: 5,
        warningLevel: null,
        dangerLevel: null,
        status: 'danger',
        statusSource: 'BIPAD-reported',
        observedAt: fresh
      }]
    },
    bipadAlerts: {
      generatedAt: fresh,
      source: 'Verified BIPAD alerts',
      sourceUrl: 'https://bipadportal.gov.np/api/v1/alert/',
      alerts: [{
        id: 'report-1',
        title: 'Verified flood report',
        district: 'Bardiya',
        observedAt: fresh,
        active: true
      }]
    }
  }, at);

  assert.deepEqual(snapshot.activeAlerts.map((alert) => alert.sourceKind), ['official', 'official']);
  assert.equal(snapshot.activeAlerts.find((alert) => alert.sourceKey === 'bipadAlerts').level, 'watch');
  assert.equal(snapshot.currentLevel, 'danger');
});

test('flood notifications only trigger for newly active alerts from previously checked sources', () => {
  const activeAlerts = [
    { id: 'dhmRiver:gauge:warning', sourceKey: 'dhmRiver' },
    { id: 'dhmRiver:gauge:danger', sourceKey: 'dhmRiver' },
    { id: 'bipadAlerts:new-report:watch', sourceKey: 'bipadAlerts' }
  ];
  const checkedSources = { dhmRiver: true, bipadAlerts: false };
  const knownActive = new Map([
    ['dhmRiver', new Set(['dhmRiver:gauge:warning'])]
  ]);

  assert.deepEqual(
    findNewActiveAlerts(activeAlerts, checkedSources, knownActive).map((alert) => alert.id),
    ['dhmRiver:gauge:danger']
  );
});

test('BIPAD latest rain-station readings map using GeoJSON location and interval averages', () => {
  const rows = normalizeBipadRainfallStations({
    results: [
      {
        id: 88,
        station: 88,
        title: 'AWS station',
        district: 999,
        point: { type: 'Point', coordinates: [84.57, 27.74] },
        measuredOn: '2026-12-18T08:55:00+05:45',
        averages: [{ interval: 1, value: '6.25' }]
      },
      {
        id: 89,
        title: 'Bardiya rain gauge',
        district: 999,
        point: { type: 'Point', coordinates: [81.7, 28.35] },
        measuredOn: '2026-12-18T08:55:00+05:45',
        averages: [{ interval: 1, value: '4.5' }]
      }
    ]
  }, now);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].district, 'Chitwan');
  assert.equal(rows[0].value, 6.25);
  assert.equal(rows[0].current, true);
  assert.equal(rows[1].district, 'Bardiya');
  assert.equal(rows[1].value, 4.5);
});

test('BIPAD flood reports require verification, a Nepal district, and current timestamps', () => {
  const alerts = normalizeBipadAlerts({
    results: [
      {
        id: 1,
        title: 'Flood warning for Bidur',
        referenceType: 'river',
        district: 'Nuwakot',
        verified: true,
        startedOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 5,
        title: 'River flooding reported near Gulariya',
        referenceType: 'river',
        district: 70,
        point: { type: 'Point', coordinates: [81.7, 28.35] },
        verified: true,
        startedOn: '2026-12-18T08:55:00+05:45',
        affectedSettlements: ['Gulariya', 'Rajapur']
      },
      {
        id: 6,
        title: 'Flood report in Bardiya',
        referenceType: 'river',
        district: 'Bardiya',
        verified: true,
        active: false,
        startedOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 7,
        title: 'Ongoing river flood in Bardiya',
        referenceType: 'river',
        district: 'Bardiya',
        verified: true,
        status: 'active',
        startedOn: '2026-12-17T00:00:00+05:45'
      },
      {
        id: 2,
        title: 'Flood warning in Rasuwa',
        referenceType: 'river',
        district: 'Rasuwa',
        verified: false,
        startedOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 3,
        title: 'Earthquake update for Nuwakot',
        referenceType: 'earthquake',
        district: 'Nuwakot',
        verified: true,
        startedOn: '2026-12-18T08:55:00+05:45'
      },
      {
        id: 4,
        title: 'Old flood warning for Rasuwa',
        referenceType: 'river',
        district: 'Rasuwa',
        verified: true,
        startedOn: '2026-12-17T08:55:00+05:45'
      }
    ]
  }, now);

  assert.equal(alerts.length, 3);
  assert.equal(alerts[0].id, '1');
  assert.equal(alerts[0].district, 'Nuwakot');
  assert.equal(alerts[1].district, 'Bardiya');
  assert.deepEqual(alerts[1].affectedSettlements, ['Gulariya', 'Rajapur']);
  assert.equal(alerts[2].id, '7');
  assert.equal(alerts[2].active, true);
});
