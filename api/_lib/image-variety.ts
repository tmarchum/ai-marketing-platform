// Image-scene variety. Pure (no DB, no network) so the rotation can be unit-tested.
//
// Hidonaim's image model was told to "pick one archetype" and answered with the
// same photograph every time: a stone street at sunset, families walking, a pale
// caption strip. The fix is to choose the scene here — activity, audience,
// place, light, shot — and to refuse any combination still in the last few posts.

export type SceneDim = {
  id: string;
  label: string;
  prompt: string;
  hints: string[];
};

export type ImageSceneRecord = {
  v: 1;
  source: 'generated' | 'real_photo';
  theme: string;
  audience: string;
  location: string;
  timeOfDay: string;
  shot: string;
  /** theme|audience|location|time|shot, or photo:<url> */
  signature: string;
  /** location|time|shot. Empty for a real photo. */
  composition: string;
  photoUrl?: string;
};

export type Catalog = {
  key: string;
  themes: SceneDim[];
  audiences: SceneDim[];
  locations: SceneDim[];
  times: SceneDim[];
  shots: SceneDim[];
  /** location+light pairs that recreate a look we already over-used */
  burnedPairs: { location: string; timeOfDay: string }[];
  constraints: string;
  forbiddenLook: string;
};

export type ImagePlan = {
  source: 'generated' | 'real_photo';
  scene: ImageSceneRecord;
  prompt: string;
  reinforcement: string;
  checks: string[];
  styleLine: string;
  photoUrl?: string;
};

export type SceneRow = {
  performance?: any;
  scheduled_at?: string | null;
  created_at?: string | null;
};

export const RECENT_WINDOW = 4;
/** A real event photo is used on every 4th post that has one available. */
export const REAL_PHOTO_EVERY = 4;

const dim = (id: string, label: string, prompt: string, hints: string[]): SceneDim =>
  ({ id, label, prompt, hints });

const ALWAYS = 'Outdoors only — never a room, hall, classroom, or tent. People are in motion: walking, running, pointing, leaning, or stepping between stations, never sitting and never lined up posing for the camera. Natural-looking Israeli audience: mixed Mediterranean features, real ages and bodies, everyday cotton clothes, not fashion models and not a stock-photo cast.';

const FORBIDDEN = 'a stone-paved pedestrian street at sunset or golden hour, kids and families walking toward the camera, with a white or blank caption strip along the bottom';

// Activities and holidays listed on chidonivut.co.il (home, glossary, testimonials):
// חנוכה, ט"ו בשבט, פסח, שבועות, ראש השנה, פורים, יום העצמאות, ידיעת הארץ,
// אחדות ישראל, קיימות, יום גיבוש, סיום שנה, טיול שנתי, יום/ערב הורים,
// אירוע קהילתי, שבוע הספר, פסטיבל שכונה, יום הולדת, בר מצווה, שבת תנועה, גיבוש צוות, ערב קיץ.
export const HIDONAIM_CATALOG: Catalog = {
  key: 'hidonaim',
  constraints: ALWAYS,
  forbiddenLook: FORBIDDEN,
  burnedPairs: [
    { location: 'neighborhood', timeOfDay: 'golden' },
    { location: 'neighborhood', timeOfDay: 'blue-dusk' },
    { location: 'city-center', timeOfDay: 'golden' },
    { location: 'city-center', timeOfDay: 'blue-dusk' },
  ],
  themes: [
    dim('local-riddles', 'local riddles',
      'A custom outdoor riddle route about THIS town: teams moving between real local landmarks, reacting to a clue written about the place itself. No holiday props.',
      []),
    dim('yediat-haaretz', 'knowing the land',
      'A ידיעת הארץ session: teams discovering a local story, one person pointing at a hill, tree, or old building while another checks the next clue. Curiosity, not a lecture.',
      ['ידיעת הארץ']),
    dim('class-day', 'class bonding day',
      'A school class-bonding day outdoors: one class spread into a few small teams racing the next station, a teacher walking at the edge.',
      ['יום גיבוש', 'גיבוש כיתה']),
    dim('end-of-year', 'end of the school year',
      'An end-of-year outdoor challenge: classmates in motion on the last weeks of school, backpacks, high energy, a finish line made of nothing but people cheering a team in.',
      ['סיום שנה', 'סוף שנה', 'סוף שנה"ל']),
    dim('annual-trip', 'annual school trip',
      'An annual school trip stopped for a riddle stage: kids with small backpacks moving along a path, a teacher counting heads while a team solves the clue.',
      ['טיול שנתי']),
    dim('parents-evening', 'parents and kids together',
      'A parents-and-kids evening outdoors: parents and children on the same team, a parent pointing, a child carrying the clue, both mid-stride.',
      ['יום הורים', 'ערב הורים', 'הנהגת הורים']),
    dim('community-event', 'community event',
      'A neighborhood-scale community event: several small teams spread across one outdoor place, each team on its own clue, a guide walking between them. Not a festival crowd.',
      ['אירוע קהילתי', 'תושבים']),
    dim('book-week', 'book week',
      'Book week outdoors: people walking a riddle route whose clues are about stories, a closed book used as a prop in someone’s hand, no readable cover text.',
      ['שבוע הספר', 'שבוע ספר']),
    dim('neighborhood-festival', 'neighborhood festival',
      'A small neighborhood festival in daylight: a few teams moving between stations among neighbors, bunting with no readable words, ordinary scale, not a concert.',
      ['פסטיבל שכונה']),
    dim('team-day', 'staff team day',
      'A team-building day for people who work together: coworkers in casual clothes cooperating on a clue outdoors, laughing, no lanyards with text, no office.',
      ['גיבוש צוות', 'יום עבודה', 'גיבוש עובד']),
    dim('youth-meeting', 'youth-movement activity',
      'A youth-movement activity: teenagers in a pack moving between stations, a young guide out front, the energy of a Saturday activity, shirts plain with no readable emblems.',
      ['שבת תנועה', 'נושא שנתי']),
    dim('birthday', 'birthday quest',
      'A children’s birthday quest outdoors: a small group of kids moving between clues, one birthday child in the middle of the action, no cake table, no indoor party room.',
      ['יום הולדת']),
    dim('bar-mitzvah', 'bar mitzvah quest',
      'A family celebration quest outdoors: mixed ages moving together on a clue route, festive but casual clothes, no synagogue interior and no posed family portrait.',
      ['בר מצווה', 'בת מצווה']),
    dim('summer-evening', 'summer evening quest',
      'A summer-evening outdoor quest before any screening: teams still on the move with clues, warm air, trees, no cinema screen and no rows of seats.',
      ['ערב קיץ', 'אירוע שנה"ל']),
    dim('sustainability', 'sustainability',
      'A sustainability quest: teams moving between outdoor stations about trees, water, and waste, one person holding a small sapling or a cloth bag, no posters with text.',
      ['קיימות']),
    dim('unity', 'unity',
      'An outdoor quest about people meeting across groups: two small teams who don’t look alike joining up on one clue, hands pointing, motion, no flags with writing.',
      ['אחדות']),
    dim('hanukkah', 'Hanukkah',
      'A Hanukkah quest outdoors: a chanukiah and a sufganiyah may be carried in someone’s hand as props, dreidels in a pocket, teams still moving between stations. Not an indoor candle-lighting.',
      ['חנוכה', 'חנוכיה', 'חנוכייה', 'סופגניות', 'סופגניה']),
    dim('tu-bishvat', 'Tu BiShvat',
      'A Tu BiShvat quest: almond blossom, saplings, and fruit carried while the group walks, planting energy, dirt on hands. Not a still-life of fruit on a table.',
      ['ט"ו בשבט', 'טו בשבט', 'ט״ו בשבט', 'נטיעות']),
    dim('pesach', 'Passover',
      'A Passover-season outdoor quest: spring light, family ages mixed on a team, a matzah cracker as an incidental prop with no readable package. Not a seder table.',
      ['פסח', 'ליל הסדר']),
    dim('shavuot', 'Shavuot',
      'A Shavuot outdoor quest: early-summer greenery, white casual shirts with no text, teams walking a route, a small basket of fruit in one hand. Not a dairy buffet indoors.',
      ['חג השבועות']),
    dim('rosh-hashana', 'Rosh Hashanah',
      'A Rosh Hashanah outdoor quest: early-autumn light, apples carried as a prop, teams moving, festive but not a dinner table and not a synagogue.',
      ['ראש השנה', 'שנה טובה']),
    dim('purim', 'Purim',
      'A Purim quest outdoors: simple homemade costumes on people who are running a clue route, masks in hand or half-on, daylight, no indoor party and no readable banners.',
      ['פורים', 'תחפושת']),
    dim('independence-day', 'Independence Day',
      'An Independence Day outdoor quest about the place: teams moving, small Israeli flags with no extra text seen from a distance, park energy, not a fireworks crowd and not a military parade.',
      ['יום העצמאות']),
  ],
  audiences: [
    dim('schools', 'schools',
      'A school group: children about 8–12 and one teacher at the edge of the frame, all in motion. The teacher is not the subject.',
      ['בית ספר', 'בתי ספר', 'בית הספר', 'בתי הספר', 'כיתה', 'תלמיד', 'מחנכ', 'גן ילדים']),
    dim('youth', 'youth movements',
      'A youth-movement group: teenagers 13–17 moving as a pack, one young guide, casual clothes, no readable emblems.',
      ['תנועת נוער', 'תנועות נוער', 'צופים', 'בני עקיבא', 'הנוער העובד', 'חניכ']),
    dim('parents', 'parent committees',
      'A parent-committee group: parents and their children on one team, parents pointing, children carrying the clue, nobody posing.',
      ['ועד הורים', 'ועדי הורים', 'הנהגת הורים', 'אגודת הורים']),
    dim('employees', 'employee team-building',
      'An employee team-building group: adults in casual clothes (no suits, no blazers, no name tags), cooperating on a clue outdoors.',
      ['עובדים', 'עובד', 'הייטק', 'גיבוש צוות', 'צוות עובדים']),
    dim('municipalities', 'municipalities and community centers',
      'A municipal / community-center group: local residents of mixed ages with one guide, neighborhood scale, about 15 visible people at most, not a council chamber.',
      ['עירי', 'מועצה', 'מתנ"ס', 'מתנס', 'מרכז קהילתי']),
    dim('families', 'families',
      'One family squad of 4–6: parents and children of mixed ages moving together, a child holding the clue, not a stroll toward the camera.',
      ['משפח']),
    dim('seniors', 'seniors',
      'Seniors about 65–80, a small group walking the route at a calm pace, a guide pointing, one person holding a phone, canes welcome. They are moving, not seated.',
      ['גיל הזהב', 'גיל השלישי', 'גמלא', 'סבא', 'סבתא', 'קשיש']),
  ],
  locations: [
    dim('park', 'a public park',
      'A real Israeli public park: eucalyptus or ficus, a path, a bit of dry grass, a playground far in the background. Not a street.',
      []),
    dim('forest', 'a forest trail',
      'An Israeli forest trail: pine or oak, a dirt path, dappled cover, no buildings and no street.',
      []),
    dim('beach', 'the beach',
      'An Israeli Mediterranean beach or its promenade: sand or the walkway above the sand, the sea in frame, people moving along the shore. Not a sunset postcard of an empty beach.',
      []),
    dim('city-center', 'a city center',
      'An Israeli city center in open daylight: a square or wide sidewalk, low buildings, shopfronts present but every sign blurred beyond reading. Not an alley and not sunset.',
      []),
    dim('neighborhood', 'a residential neighborhood',
      'A residential Israeli neighborhood in open daylight: a courtyard path or sidewalk beside limestone apartment blocks, a small garden. Not a view straight down a stone street into the sun.',
      []),
  ],
  times: [
    dim('morning', 'early morning',
      'Early morning: cool light, long soft shadows, sun still low but the sky pale and not orange.',
      []),
    dim('midday', 'harsh midday',
      'Harsh Israeli midday: sun high, hard black shadows, slightly overexposed, no golden color.',
      []),
    dim('afternoon', 'bright afternoon',
      'Bright mid-afternoon: sun still high, clear neutral daylight, no sunset color.',
      []),
    dim('golden', 'golden hour',
      'Golden hour in an OPEN place (park, forest, or beach only): warm side light on faces. Not a street canyon and not the sun sitting at the end of a road.',
      []),
    dim('blue-dusk', 'blue dusk',
      'Blue dusk after the sun is gone: cool blue sky, a few practical lights just coming on, no orange sunset glow.',
      []),
  ],
  shots: [
    dim('riddle-sheet', 'close-up of a riddle sheet',
      'Close documentary framing on a printed riddle card held at chest height. The writing is blurred and illegible. Feet and bodies are already stepping toward the next station.',
      []),
    dim('phone', 'phone in hand',
      'A phone gripped in a hand at chest height, fingers wrapped around it, the screen out of focus. The other hand points forward and the holder is mid-stride.',
      []),
    dim('awards', 'awards moment',
      'An outdoor awards moment: people stepping forward and clapping, a simple ribbon or medal in motion from one hand to another, no stage, no backdrop, no podium sign.',
      []),
    dim('team-solving', 'team solving together',
      'A team of 4–6 shoulder to shoulder over one clue, leaning, gesturing, one arm pointing at the surroundings, weight on the front foot as if they are about to move.',
      []),
  ],
};

export function catalogForBusiness(name: string): Catalog | null {
  if (/חידונ|חידוניווט|hidonaim|chidonivut/i.test(name || '')) return HIDONAIM_CATALOG;
  return null;
}

const GENERATED_URL = /generated|gemini_generated|\/cache\/|logo|favicon|icon/i;

/** Owner uploads and files stored under an event-photo prefix. AI output is not a real photo. */
export function isRealEventPhotoUrl(url: string): boolean {
  if (typeof url !== 'string') return false;
  const clean = url.split('?')[0];
  if (!/^https?:\/\//i.test(clean)) return false;
  if (GENERATED_URL.test(clean)) return false;
  if (/-v\d+\.(jpe?g|png|webp)$/i.test(clean)) return false;
  if (/-real\.(jpe?g|png|webp)$/i.test(clean)) return false;
  if (/-upload\.(jpe?g|png|webp)$/i.test(clean)) return true;
  if (/\/(?:events|event-photos|real-photos)\//i.test(clean)) return true;
  return false;
}

export function readStoredScene(raw: unknown): ImageSceneRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<ImageSceneRecord>;
  if (s.source !== 'generated' && s.source !== 'real_photo') return null;
  const location = String(s.location || '');
  const timeOfDay = String(s.timeOfDay || '');
  const shot = String(s.shot || '');
  if (s.source === 'generated' && (!location || !timeOfDay || !shot)) return null;
  const composition = s.source === 'generated'
    ? (s.composition || `${location}|${timeOfDay}|${shot}`)
    : '';
  return {
    v: 1,
    source: s.source,
    theme: String(s.theme || ''),
    audience: String(s.audience || ''),
    location,
    timeOfDay,
    shot,
    signature: String(s.signature || ''),
    composition: String(composition),
    photoUrl: s.photoUrl ? String(s.photoUrl) : undefined,
  };
}

/** Newest scheduled scene first. Rows without a stored scene are ignored. */
export function recentScenes(rows: SceneRow[], limit = 8): ImageSceneRecord[] {
  const out: { at: string; scene: ImageSceneRecord }[] = [];
  for (const row of rows || []) {
    const scene = readStoredScene(row?.performance?.image_scene);
    if (!scene) continue;
    out.push({ at: String(row.scheduled_at || row.created_at || ''), scene });
  }
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out.slice(0, limit).map(x => x.scene);
}

function dimMatches(d: SceneDim, text: string): boolean {
  return d.hints.some(h => h && text.includes(h));
}

function rankDims(
  dims: SceneDim[],
  recent: ImageSceneRecord[],
  field: 'theme' | 'audience' | 'location' | 'timeOfDay' | 'shot',
  text: string,
  preferText: boolean,
  block: string[],
): SceneDim[] {
  const blocked = new Set(block.filter(Boolean));
  const matched = preferText ? dims.filter(d => dimMatches(d, text)) : [];
  const pool = matched.length ? matched : dims;
  const open = pool.filter(d => !blocked.has(d.id));
  const use = open.length ? open : pool;
  return [...use].sort((a, b) => {
    const ra = recent.findIndex(r => r[field] === a.id);
    const rb = recent.findIndex(r => r[field] === b.id);
    const sa = ra === -1 ? 1000 : ra;
    const sb = rb === -1 ? 1000 : rb;
    if (sa !== sb) return sb - sa;
    return dims.indexOf(a) - dims.indexOf(b);
  });
}

function photoDue(recent: ImageSceneRecord[], photos: { url: string }[]): { url: string } | null {
  if (!photos.length) return null;
  const idx = recent.findIndex(r => r.source === 'real_photo');
  const due = idx === -1 ? recent.length >= REAL_PHOTO_EVERY - 1 : idx >= REAL_PHOTO_EVERY - 1;
  if (!due) return null;
  const used = new Set(recent.map(r => r.photoUrl).filter((u): u is string => !!u));
  return photos.find(p => p.url && !used.has(p.url)) || null;
}

export function sceneQualityChecks(cat: Catalog, scene: ImageSceneRecord): string[] {
  if (scene.source !== 'generated') return [];
  const location = cat.locations.find(d => d.id === scene.location);
  const time = cat.times.find(d => d.id === scene.timeOfDay);
  const shot = cat.shots.find(d => d.id === scene.shot);
  const forbidden = `Fail if it shows this forbidden composition: ${cat.forbiddenLook}.`;
  if (!location || !time || !shot) return [
    'Fail if the scene is indoors, if people are sitting, or if they are lined up posing for the camera.',
    forbidden,
  ];
  return [
    'Fail if the scene is indoors, if people are sitting, or if they are lined up posing for the camera.',
    forbidden,
    `The required place is ${location.label}. The required light is ${time.label}. The required shot is ${shot.label}. Fail if the place, the light, or the shot is clearly a different one.`,
  ];
}

function renderGenerated(cat: Catalog, theme: SceneDim, audience: SceneDim, location: SceneDim, time: SceneDim, shot: SceneDim): ImagePlan {
  const composition = `${location.id}|${time.id}|${shot.id}`;
  const scene: ImageSceneRecord = {
    v: 1,
    source: 'generated',
    theme: theme.id,
    audience: audience.id,
    location: location.id,
    timeOfDay: time.id,
    shot: shot.id,
    signature: `${theme.id}|${audience.id}|${composition}`,
    composition,
  };
  const prompt = [
    'Photorealistic documentary photograph, square, of one moment in an outdoor Israeli riddle-navigation activity.',
    `ACTIVITY: ${theme.prompt}`,
    `WHO: ${audience.prompt}`,
    `WHERE: ${location.prompt}`,
    `LIGHT: ${time.prompt}`,
    `SHOT: ${shot.prompt}`,
    `ALWAYS: ${cat.constraints}`,
    `NEVER: ${cat.forbiddenLook}.`,
  ].join('\n');
  const reinforcement = `FINAL FRAME — place: ${location.label}. Light: ${time.label}. Shot: ${shot.label}. Who: ${audience.label}. ${cat.constraints} FORBIDDEN, do not draw it: ${cat.forbiddenLook}.`;
  const checks = sceneQualityChecks(cat, scene);
  const styleLine = `editorial documentary photography. Light exactly as specified: ${time.prompt} Natural skin, casual clothes, slight motion blur on whoever is moving.`;
  return { source: 'generated', scene, prompt, reinforcement, checks, styleLine };
}

export function pickImagePlan(input: {
  catalog: Catalog;
  postText: string;
  recent: ImageSceneRecord[];
  realPhotos?: { url: string }[];
}): { photo: ImagePlan | null; generated: ImagePlan } {
  const cat = input.catalog;
  const text = input.postText || '';
  const recent = input.recent || [];
  const prev = recent.find(r => r.source === 'generated' && r.composition);
  const recentComps = new Set(
    recent.slice(0, RECENT_WINDOW).map(r => r.composition).filter(Boolean),
  );
  const burned = new Set(cat.burnedPairs.map(p => `${p.location}|${p.timeOfDay}`));

  const theme = rankDims(cat.themes, recent, 'theme', text, true, prev ? [prev.theme] : [])[0];
  const audience = rankDims(cat.audiences, recent, 'audience', text, true, prev ? [prev.audience] : [])[0];
  const locOrder = rankDims(cat.locations, recent, 'location', text, false, prev ? [prev.location] : []);
  const timeOrder = rankDims(cat.times, recent, 'timeOfDay', text, false, prev ? [prev.timeOfDay] : []);
  const shotOrder = rankDims(cat.shots, recent, 'shot', text, false, prev ? [prev.shot] : []);

  const search = (avoidRecent: boolean, avoidBurned: boolean) => {
    for (const location of locOrder) {
      for (const time of timeOrder) {
        if (avoidBurned && burned.has(`${location.id}|${time.id}`)) continue;
        for (const shot of shotOrder) {
          const composition = `${location.id}|${time.id}|${shot.id}`;
          if (avoidRecent && recentComps.has(composition)) continue;
          if (prev && composition === prev.composition) continue;
          return { location, time, shot };
        }
      }
    }
    return null;
  };

  const found = search(true, true) || search(false, true) || search(false, false);
  const location = found?.location || locOrder[0];
  const time = found?.time || timeOrder[0];
  const shot = found?.shot || shotOrder[0];
  const generated = renderGenerated(cat, theme, audience, location, time, shot);

  const photo = photoDue(recent, input.realPhotos || []);
  if (!photo) return { photo: null, generated };
  const photoPlan: ImagePlan = {
    source: 'real_photo',
    photoUrl: photo.url,
    prompt: '',
    reinforcement: '',
    checks: [],
    styleLine: '',
    scene: {
      v: 1,
      source: 'real_photo',
      theme: '',
      audience: '',
      location: '',
      timeOfDay: '',
      shot: '',
      signature: `photo:${photo.url}`,
      composition: '',
      photoUrl: photo.url,
    },
  };
  return { photo: photoPlan, generated };
}
