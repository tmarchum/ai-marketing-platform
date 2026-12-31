// Run: npm test   (inside /api)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CINEMA_CATALOG,
  HIDONAIM_CATALOG,
  catalogForBusiness,
  isRealEventPhotoUrl,
  pickImagePlan,
  readStoredScene,
  recentScenes,
  type Catalog,
  type ImageSceneRecord,
} from './image-variety.js';

const ids = (xs: { id: string }[]) => xs.map(x => x.id);

test('Hidonaim catalog covers the activities, audiences, places, and shots the brief names', () => {
  const themes = ids(HIDONAIM_CATALOG.themes);
  for (const id of ['hanukkah', 'tu-bishvat', 'yediat-haaretz', 'pesach', 'shavuot', 'rosh-hashana', 'purim', 'independence-day', 'parents-evening', 'team-day', 'youth-meeting', 'community-event']) {
    assert.ok(themes.includes(id), id);
  }
  assert.deepEqual(ids(HIDONAIM_CATALOG.audiences), [
    'schools', 'youth', 'parents', 'employees', 'municipalities', 'families', 'seniors',
  ]);
  assert.deepEqual(ids(HIDONAIM_CATALOG.locations), [
    'park', 'forest', 'beach', 'city-center', 'neighborhood',
  ]);
  assert.deepEqual(ids(HIDONAIM_CATALOG.shots), [
    'riddle-sheet', 'phone', 'awards', 'team-solving',
  ]);
  assert.match(HIDONAIM_CATALOG.constraints, /Outdoors only/);
  assert.match(HIDONAIM_CATALOG.constraints, /People are in motion/);
  assert.match(HIDONAIM_CATALOG.constraints, /Natural-looking Israeli audience/);
  assert.match(HIDONAIM_CATALOG.forbiddenLook, /stone-paved pedestrian street/);
});

test('catalog is selected by business name and other businesses are left alone', () => {
  assert.equal(catalogForBusiness('החידונאים')?.key, 'hidonaim');
  assert.equal(catalogForBusiness('חידוניווט')?.key, 'hidonaim');
  assert.equal(catalogForBusiness('הקולנוע הנודד')?.key, 'cinema');
  assert.equal(catalogForBusiness('צייד טיסות'), null);
});

test('a fresh Hidonaim post is not the sunset street, and the brief states the constraints', () => {
  const plan = pickImagePlan({
    catalog: HIDONAIM_CATALOG,
    postText: 'פעילות חידוניווט בשכונה',
    recent: [],
    realPhotos: [],
  });
  const g = plan.generated;
  assert.equal(plan.photo, null);
  assert.equal(g.scene.location, 'park');
  assert.equal(g.scene.timeOfDay, 'morning');
  assert.equal(g.scene.shot, 'riddle-sheet');
  assert.notEqual(`${g.scene.location}|${g.scene.timeOfDay}`, 'neighborhood|golden');
  assert.match(g.prompt, /Outdoors only/);
  assert.match(g.prompt, /People are in motion/);
  assert.match(g.prompt, /Natural-looking Israeli audience/);
  assert.match(g.prompt, /stone-paved pedestrian street/);
  assert.doesNotMatch(g.prompt, /Pick ONE archetype/);
  assert.match(g.checks.join('\n'), /a public park/);
  assert.match(g.checks.join('\n'), /forbidden composition/);
});

test('eight posts in a row never repeat a composition from the previous four', () => {
  const recent: ImageSceneRecord[] = [];
  const signatures = new Set<string>();
  for (let i = 0; i < 8; i++) {
    const g = pickImagePlan({
      catalog: HIDONAIM_CATALOG,
      postText: 'פעילות חידוניווט בשכונה',
      recent,
      realPhotos: [],
    }).generated;
    for (const prev of recent.slice(0, 4)) {
      assert.notEqual(g.scene.composition, prev.composition);
      assert.notEqual(g.scene.signature, prev.signature);
    }
    if (recent[0]?.source === 'generated') {
      assert.notEqual(g.scene.location, recent[0].location);
      assert.notEqual(g.scene.timeOfDay, recent[0].timeOfDay);
      assert.notEqual(g.scene.shot, recent[0].shot);
    }
    const burned = HIDONAIM_CATALOG.burnedPairs.some(p =>
      p.location === g.scene.location && p.timeOfDay === g.scene.timeOfDay);
    assert.equal(burned, false);
    signatures.add(g.scene.signature);
    recent.unshift(g.scene);
  }
  assert.equal(signatures.size, 8);
});

test('a holiday or an audience named in the post is locked, and the composition still changes', () => {
  const prev = pickImagePlan({
    catalog: HIDONAIM_CATALOG, postText: 'סתם פוסט', recent: [], realPhotos: [],
  }).generated.scene;
  const hanukkah = pickImagePlan({
    catalog: HIDONAIM_CATALOG,
    postText: 'סוגרים תאריכים לחנוכה לבתי הספר',
    recent: [prev],
    realPhotos: [],
  }).generated;
  assert.equal(hanukkah.scene.theme, 'hanukkah');
  assert.equal(hanukkah.scene.audience, 'schools');
  assert.notEqual(hanukkah.scene.composition, prev.composition);

  const tu = pickImagePlan({
    catalog: HIDONAIM_CATALOG,
    postText: 'נטיעות לט״ו בשבט עם ידיעת הארץ',
    recent: [hanukkah.scene],
    realPhotos: [],
  }).generated;
  // Both themes match; the one that was not just used wins.
  assert.equal(tu.scene.theme, 'yediat-haaretz');

  const onlyTu = pickImagePlan({
    catalog: HIDONAIM_CATALOG,
    postText: 'נטיעות לטו בשבט',
    recent: [hanukkah.scene],
    realPhotos: [],
  }).generated;
  assert.equal(onlyTu.scene.theme, 'tu-bishvat');

  assert.equal(pickImagePlan({
    catalog: HIDONAIM_CATALOG, postText: 'גיבוש עובדים להייטק', recent: [], realPhotos: [],
  }).generated.scene.audience, 'employees');
  assert.equal(pickImagePlan({
    catalog: HIDONAIM_CATALOG, postText: 'סבא וסבתא יוצאים לניווט', recent: [], realPhotos: [],
  }).generated.scene.audience, 'seniors');
  assert.equal(pickImagePlan({
    catalog: HIDONAIM_CATALOG, postText: 'הצופים יוצאים לשבת תנועה', recent: [], realPhotos: [],
  }).generated.scene.audience, 'youth');
  assert.equal(pickImagePlan({
    catalog: HIDONAIM_CATALOG, postText: 'המועצה והמתנ"ס מזמינים', recent: [], realPhotos: [],
  }).generated.scene.audience, 'municipalities');
});

test('the same picker rotates a different business catalog', () => {
  const mini: Catalog = {
    key: 'mini',
    constraints: HIDONAIM_CATALOG.constraints,
    forbiddenLook: 'the previous postcard',
    burnedPairs: [],
    themes: [
      { id: 'a', label: 'A', prompt: 'theme A', hints: ['אלף'] },
      { id: 'b', label: 'B', prompt: 'theme B', hints: ['בית'] },
    ],
    audiences: [
      { id: 'one', label: 'one', prompt: 'audience one', hints: [] },
      { id: 'two', label: 'two', prompt: 'audience two', hints: [] },
    ],
    locations: ['park', 'forest', 'beach'].map(id => ({ id, label: id, prompt: id, hints: [] })),
    times: ['morning', 'midday', 'afternoon'].map(id => ({ id, label: id, prompt: id, hints: [] })),
    shots: ['wide', 'detail'].map(id => ({ id, label: id, prompt: id, hints: [] })),
  };
  const recent: ImageSceneRecord[] = [];
  const comps = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const g = pickImagePlan({ catalog: mini, postText: '', recent, realPhotos: [] }).generated;
    assert.equal(comps.has(g.scene.composition), false);
    comps.add(g.scene.composition);
    recent.unshift(g.scene);
  }
  assert.equal(comps.size, 4);
});

test('real event photos are mixed in, then not repeated while they are still recent', () => {
  const gen = (n: number): ImageSceneRecord => ({
    v: 1, source: 'generated', theme: 'local-riddles', audience: 'schools',
    location: 'park', timeOfDay: 'morning', shot: 'phone',
    signature: `s${n}`, composition: `park|morning|phone${n}`,
  });
  const photos = [
    { url: 'https://cdn.example/media/a-upload.jpg' },
    { url: 'https://cdn.example/media/b-upload.jpg' },
  ];
  const notYet = pickImagePlan({
    catalog: HIDONAIM_CATALOG, postText: '', recent: [gen(1), gen(2)], realPhotos: photos,
  });
  assert.equal(notYet.photo, null);

  const due = pickImagePlan({
    catalog: HIDONAIM_CATALOG, postText: '', recent: [gen(1), gen(2), gen(3)], realPhotos: photos,
  });
  assert.equal(due.photo?.photoUrl, photos[0].url);
  assert.equal(due.photo?.scene.source, 'real_photo');

  const held = pickImagePlan({
    catalog: HIDONAIM_CATALOG,
    postText: '',
    recent: [due.photo!.scene, gen(1), gen(2), gen(3)],
    realPhotos: [photos[0]],
  });
  assert.equal(held.photo, null);

  const other = pickImagePlan({
    catalog: HIDONAIM_CATALOG,
    postText: '',
    recent: [gen(4), gen(5), gen(6), due.photo!.scene],
    realPhotos: photos,
  });
  assert.equal(other.photo?.photoUrl, photos[1].url);
});

test('stored scenes round-trip and recent order follows the schedule', () => {
  const stored = readStoredScene({
    source: 'generated', theme: 'hanukkah', audience: 'schools',
    location: 'forest', timeOfDay: 'midday', shot: 'awards',
  });
  assert.equal(stored?.composition, 'forest|midday|awards');
  assert.equal(readStoredScene({ source: 'generated', theme: 'x' }), null);
  assert.equal(readStoredScene(null), null);

  const rows = [
    { scheduled_at: '2026-12-01T08:00:00Z', performance: { image_scene: stored } },
    { scheduled_at: '2026-12-10T08:00:00Z', performance: {} },
    { scheduled_at: '2026-12-05T08:00:00Z', created_at: '2026-11-01T00:00:00Z', performance: { image_scene: { ...stored, location: 'beach', composition: '' } } },
  ];
  const recent = recentScenes(rows);
  assert.equal(recent.length, 2);
  assert.equal(recent[0].location, 'beach');
  assert.equal(recent[0].composition, 'beach|midday|awards');
  assert.equal(recent[1].location, 'forest');
});

test('real-photo detection keeps owner uploads and drops generated images', () => {
  assert.equal(isRealEventPhotoUrl('https://x.supabase.co/storage/v1/object/public/media/media/u/1-upload.jpg'), true);
  assert.equal(isRealEventPhotoUrl('https://x.supabase.co/storage/v1/object/public/media/events/biz/photo.png'), true);
  assert.equal(isRealEventPhotoUrl('https://x.supabase.co/storage/v1/object/public/media/media/u/1-v1.jpg'), false);
  assert.equal(isRealEventPhotoUrl('https://cdn.example/c5322fe8c_generated_image.png'), false);
  assert.equal(isRealEventPhotoUrl('https://cdn.example/Gemini_Generated_Image_abc.png'), false);
  assert.equal(isRealEventPhotoUrl('https://cdn.example/logo.png'), false);
  assert.equal(isRealEventPhotoUrl(''), false);
});

test('cinema: an outdoor post never lands in a hall, and a hall post always does', () => {
  const outdoor = pickImagePlan({ catalog: CINEMA_CATALOG, postText: 'ערב סרט בקיץ בגינה', recent: [] }).generated;
  assert.ok(!['community-hall', 'senior-hall', 'gym', 'multipurpose', 'winter-hall'].includes(outdoor.scene.location), outdoor.scene.location);
  const senior = pickImagePlan({ catalog: CINEMA_CATALOG, postText: 'הקרנה במועדון גמלאים', recent: [] }).generated;
  assert.equal(senior.scene.location, 'senior-hall');
  assert.match(senior.prompt, /INDOORS/);
});

test('cinema: consecutive posts rotate place, light, and shot', () => {
  let recent: ImageSceneRecord[] = [];
  const seen: string[] = [];
  for (let i = 0; i < 6; i++) {
    const g = pickImagePlan({ catalog: CINEMA_CATALOG, postText: 'ערב סרט', recent }).generated;
    seen.push(g.scene.composition);
    recent = [g.scene, ...recent];
  }
  assert.equal(new Set(seen).size, 6);
  assert.ok(new Set(seen.map(c => c.split('|')[0])).size >= 3, 'places should vary');
});

test('cinema prompt keeps the screen and sightline rules', () => {
  const g = pickImagePlan({ catalog: CINEMA_CATALOG, postText: 'ערב סרט', recent: [] }).generated;
  assert.match(g.reinforcement, /INFLATABLE screen/);
  assert.match(g.reinforcement, /Nothing stands between the audience and the screen/);
  assert.ok(g.checks.some(c => /inflatable screen/.test(c)));
});

test('hidonaim: a post about staying near the office is never set on the beach', () => {
  for (const last of ['beach', 'city-center', 'neighborhood', 'park']) {
    const recent = [{ v: 1, source: 'generated', theme: 'team-day', audience: 'employees', location: last, timeOfDay: 'afternoon', shot: 'phone', signature: 'x', composition: `${last}|afternoon|phone` }] as any;
    const { generated } = pickImagePlan({ catalog: HIDONAIM_CATALOG, postText: 'גיבוש צוות קרוב למשרד, בלי נסיעות', recent });
    assert.ok(['city-center', 'neighborhood'].includes(generated.scene.location));
  }
});
