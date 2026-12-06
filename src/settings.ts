import { db } from './db';

export interface Persona {
  name: string;
  age: number;
  /** Promptchan id of the saved image that defines her face (AI Character). */
  characterImageId: string;
  /** Promptchan image model used for photos and text-to-video first frames. */
  imageModel: string;
  /** Appearance words added to every photo prompt so she stays consistent. */
  lookPrompt: string;
  negativePrompt: string;
  /** Prompt to make the reference portrait on the Promptchan website. */
  basePortraitPrompt: string;
  bio: string;
  captionStyle: string;
}

export interface PricePreset {
  key: string;
  group: 'A' | 'B' | 'C' | 'D' | 'E';
  label: string;
  cents: number;
  audience: 'subscribers' | 'followers-and-subscribers';
  note: string;
}

export interface Settings {
  persona: Persona;
  prices: PricePreset[];
  captions: string[];
}

export const DEFAULTS: Settings = {
  persona: {
    name: 'Ivy Marlowe',
    age: 26,
    characterImageId: '',
    imageModel: 'Realism XL 2',
    lookPrompt:
      '26 year old woman, shoulder-length wavy auburn hair, green eyes, light freckles across her nose, ' +
      'cheeky smirk, curvy athletic figure, natural skin texture, photorealistic',
    negativePrompt: 'teen, young-looking, childlike, school uniform, cartoon, deformed hands, extra fingers, blurry',
    basePortraitPrompt:
      'photo of a 26 year old woman, shoulder-length wavy auburn hair, green eyes, light freckles across her nose, ' +
      'cheeky smirk, curvy athletic figure, fitted black off-shoulder top, soft golden-hour window light, ' +
      'cosy apartment background, realistic skin texture, 85mm portrait, sharp focus',
    bio:
      "Ivy 🍒 26, cheeky, a little bit trouble. I'm an AI-generated virtual creator, not a real person, " +
      'and every photo and video here is AI-made. DMs open for customs 💌',
    captionStyle:
      'Playful, teasing and confident. Short (1-2 lines), one or two emojis, ends with a nudge to unlock or reply. ' +
      'Suggest, never describe: the content sells, the caption flirts. No claims to be a real person.',
  },
  prices: [
    { key: 'sub', group: 'A', label: 'Monthly subscription (launch)', cents: 999, audience: 'subscribers', note: 'Set in Fanvue settings. Raise to $14.99 once the feed has 40+ posts.' },
    { key: 'clip', group: 'B', label: 'Single explicit clip (6-10s)', cents: 699, audience: 'subscribers', note: 'One Promptchan clip.' },
    { key: 'clip_long', group: 'B', label: 'Extended explicit video (20-30s)', cents: 1299, audience: 'subscribers', note: 'A clip plus 2-3 extends.' },
    { key: 'vid_pack5', group: 'C', label: 'Video pack: 5 clips', cents: 2499, audience: 'subscribers', note: 'About 30% off buying singly.' },
    { key: 'vid_pack10', group: 'C', label: 'Video pack: 10 clips', cents: 3999, audience: 'subscribers', note: 'About 40% off buying singly.' },
    { key: 'custom_photo', group: 'D', label: 'Personalised photo set (5)', cents: 2499, audience: 'subscribers', note: 'Fan picks outfit and scene. Sent in DMs.' },
    { key: 'custom_video', group: 'D', label: 'Personalised video (says your name)', cents: 3499, audience: 'subscribers', note: 'v4-voice clip with their name. Sent in DMs.' },
    { key: 'custom_combo', group: 'D', label: 'Personalised video + 5 photos', cents: 4999, audience: 'subscribers', note: 'Bundle of both customs.' },
    { key: 'photo_set', group: 'E', label: 'Explicit photo set (4-5)', cents: 799, audience: 'subscribers', note: 'One themed set.' },
    { key: 'photo_pack', group: 'E', label: 'Photo pack (15-20)', cents: 1999, audience: 'subscribers', note: 'Three or four sets in one.' },
    { key: 'teaser', group: 'A', label: 'Free teaser (followers too)', cents: 0, audience: 'followers-and-subscribers', note: 'Non-explicit tease to pull followers into subscribing.' },
  ],
  captions: [
    "Couldn't decide what to wear today... so I didn't 😇 Unlock to see how that went.",
    'Good girls post selfies. I post... this 😏',
    'POV: you came home early and caught me 🙈',
    'Too naughty for the feed, so it lives behind the lock 🔒💋',
    'I made this one thinking about you. Don\'t tell the others 🤫',
    'Morning stretches hit different when nobody\'s watching... except you 👀',
    'Bundle drop: five clips, zero shame 😘',
    'Warning: may cause you to forget your password. Worth it 😉',
    'Rate my mood today from 1 to 10. Wrong answers only 😈',
    'Customs are open 💌 Tell me your name and I\'ll say it just how you like it.',
  ],
};

export async function getSettings(): Promise<Settings> {
  const r = await db().query<{ key: string; value: unknown }>('select key, value from settings');
  const stored = Object.fromEntries(r.rows.map((x) => [x.key, x.value])) as Partial<Settings>;
  return {
    persona: { ...DEFAULTS.persona, ...(stored.persona ?? {}) },
    prices: stored.prices ?? DEFAULTS.prices,
    captions: stored.captions ?? DEFAULTS.captions,
  };
}

export async function saveSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> {
  await db().query(
    `insert into settings (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
}
