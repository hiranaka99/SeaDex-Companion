// After checking a change is meant, `UPDATE_LISTINGS=1 npm test -- file-names` rewrites tests/fixtures/file-names.txt.
// To add a name, append a line `?<tab><tab><name>` and rewrite the file.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { FILE_NAME_MEMO_LIMIT, episodeFromFilename, episodeRangeLabel, episodeTitle } from '../shared/releases.js'

const FILE = new URL('../../tests/fixtures/file-names.txt', import.meta.url)

function reading(name: string): string {
  const episode = episodeFromFilename(name)
  if (!episode) return '∅'
  const season = episode.season === null ? '-' : `S${episode.season}`
  return `${season}:${episode.episode}${episode.last ? `-${episode.last}` : ''}${episode.piece ? `/${episode.piece}` : ''}${episode.explicit ? '' : '?'}`
}

test('every file name of the catalog sample reads as tests/fixtures/file-names.txt records', () => {
  const recorded = readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n')
  const names = recorded
    .split('\n')
    .filter(Boolean)
    .map(line => line.split('\t').slice(2).join('\t'))
  const read = `${names.map(name => [reading(name), episodeTitle(name) ?? '', name].join('\t')).join('\n')}\n`
  if (process.env.UPDATE_LISTINGS) writeFileSync(FILE, read)
  assert.equal(
    read,
    process.env.UPDATE_LISTINGS ? read : recorded,
    'A file name reads differently. If the change is meant, run UPDATE_LISTINGS=1 npm test -- file-names and read the diff.',
  )
})

test('a file name is read once while it is remembered, and the memory never outgrows its bound', () => {
  const name = '[Holomux] Memo Show 03 [BD 1080p][61C78D1D].mkv'
  const first = episodeFromFilename(name)
  assert.deepEqual(first, { season: null, episode: 3, explicit: false })
  assert.equal(episodeFromFilename(name), first, 'a name read again gives the reading it is remembered by')
  assert.equal(episodeTitle(name), 'Memo Show')
  assert.ok(Object.isFrozen(first), 'a remembered reading is shared, so no caller can change it')

  const latest = `Memo Show ${FILE_NAME_MEMO_LIMIT} - 01 [1080p].mkv`
  for (let index = 1; index <= FILE_NAME_MEMO_LIMIT; index++) episodeFromFilename(`Memo Show ${index} - 01 [1080p].mkv`)
  const remembered = episodeFromFilename(latest)
  assert.equal(episodeFromFilename(latest), remembered)
  const reread = episodeFromFilename(name)
  assert.notEqual(reread, first, 'the name read longest ago was forgotten, so it is read anew')
  assert.deepEqual(reread, first, 'and reads the same')
})

test('audio channel layouts in filenames are never read as episode numbers', () => {
  const movie = '[Buggy] Cosmic Princess Kaguya! (2026) v2 (WEBrip 1080p HEVC x265 E-AC3 5.1) [Dual Audio].mkv'
  assert.equal(episodeFromFilename(movie), null)
  assert.equal(episodeRangeLabel([movie]), null)
  assert.equal(episodeFromFilename('[Group] Show - 07 (1080p AAC 2.0).mkv')?.episode, 7)
  assert.equal(episodeFromFilename('[Group] Show - 13.5 [1080p].mkv')?.episode, 13.5)
  assert.equal(episodeFromFilename('Show S01 1080p BluRay FLAC 2.0 x264 - 03.mkv')?.episode, 3)
})

test('a season named in words is never read as the episode number', () => {
  const lulu = '[Lulu] Attack on Titan Season 3 - 14 [BD 1080p HEVC FLAC][Dual-Audio].mkv'
  assert.deepEqual(episodeFromFilename(lulu), { season: null, episode: 14, explicit: false })
  assert.equal(episodeFromFilename('[Group] Show Season 2 - 05v2 [1080p].mkv')?.episode, 5)
  assert.equal(episodeFromFilename('[sam] Haikyuu!! Second Season - 01 [BD 1080p FLAC] [0A1B2C3D].mkv')?.episode, 1)
  assert.equal(episodeFromFilename('[Group] Show 2nd Season 25 [1080p].mkv')?.episode, 25)
  assert.equal(episodeFromFilename('[Group] Show Final Season 07 [1080p].mkv')?.episode, 7)
})

test('scene tags with a dot between season and episode, such as "S05.E01", name the episode', () => {
  assert.deepEqual(episodeFromFilename('JoJos.Bizarre.Adventure.S05.E25.1080p.BluRay.REMUX.AVC.FLAC2.1-RUDY.mkv'), {
    season: 5,
    episode: 25,
    explicit: true,
  })
})

test('a label that lacks its S or its E names the episode, and a year after an S names none', () => {
  const first = { season: 1, episode: 5, explicit: true }
  for (const label of ['S0105', 'S0105v2', '01E05', '1E05', '01E05v2'])
    assert.deepEqual(episodeFromFilename(`[Group] Show - ${label} [1080p].mkv`), first, label)
  assert.equal(episodeTitle('SANDA.S0105.1080p.mkv'), 'SANDA')
  assert.equal(episodeFromFilename('Show.S2019.1080p.mkv'), null)
  assert.equal(episodeFromFilename('Show.S01051.1080p.mkv'), null)
  assert.deepEqual(episodeFromFilename('Show S0105 - S02E03 [1080p].mkv'), { season: 2, episode: 3, explicit: true })
})

test('a number stuck to a closing bracket at the end of a name is its episode only when no other is set apart', () => {
  assert.equal(episodeFromFilename('[AC] MM! - 07 [BD][1080p][84AD1FA0]-012.mkv')?.episode, 7)
  assert.equal(episodeFromFilename('[Group][Show]-05.mkv')?.episode, 5)
})

test('one special labelled S00Exx does not hide the regular episodes of a batch numbered without labels', () => {
  const batch = Array.from({ length: 23 }, (_, index) => `[G] Show - ${String(index + 1).padStart(2, '0')} [BD].mkv`)
  assert.equal(episodeRangeLabel([...batch, '[G] Show - 17.5 (S00E01) [BD].mkv']), 'Eps 1–23')
  assert.equal(episodeRangeLabel(['[G] Show - (S00E01) [BD].mkv']), 'Ep 1')
})

test('a version suffix such as "01v2" still names the episode', () => {
  assert.equal(episodeFromFilename('[sam] Dr. STONE - New World - 01v2 [BD 1080p FLAC] [C878A21C].mkv')?.episode, 1)
  assert.equal(episodeFromFilename('[Group] Show - Episode 05v3 [1080p].mkv')?.episode, 5)
  assert.equal(episodeFromFilename('[Group] Show - 13.5v2 [1080p].mkv')?.episode, 13.5)
  assert.equal(episodeFromFilename('Show.S01E01v2.1080p.BluRay.mkv')?.episode, 1)
})

test('dot-separated SxxExx tags such as ".1080p" are not read as fractional episodes', () => {
  assert.deepEqual(episodeFromFilename('Fate.Zero.2011.S01E01.1080p.BluRay.Opus2.0.H.265-LYS1TH3A.mkv'), {
    season: 1,
    episode: 1,
    explicit: true,
  })
  assert.equal(episodeFromFilename('Trigun.1998.S01E01.576p.DVD.x265.AC35.1.DUAL-SneedFix.mkv')?.episode, 1)
  assert.deepEqual(
    episodeFromFilename('Yamada-kun.and.the.Seven.Witches.S00E01.480p.DVDRip.Opus2.0.x264-Headpatter.mkv'),
    { season: 0, episode: 1, explicit: true },
  )
  assert.deepEqual(episodeFromFilename('Clannad.After.Story.2008.s02e01.1080p.BluRay.Opus.2.0.x265.v2-UDF.mkv'), {
    season: 2,
    episode: 1,
    explicit: true,
  })
  assert.equal(episodeFromFilename('Hinomaru.Sumo.S01E13.100-yen-coin.Training.1080p.REMUX-FraMeSToR.mkv')?.episode, 13)
  assert.equal(episodeFromFilename('Show.Episode.04.2011.1080p.BluRay.mkv')?.episode, 4)
  assert.equal(episodeFromFilename('NANA - S01E11.5 (1080p VRV Dual Audio WEB-DL -KS-).mkv')?.episode, 11.5)
  assert.equal(episodeFromFilename('Show.S01E11.5v2.1080p.BluRay.mkv')?.episode, 11.5)
})

test('an episode title that starts with a digit is not read as a fractional episode', () => {
  const scott = (episode: string) =>
    `Scott.Pilgrim.Takes.Off.S01E${episode}.1080p.BluRay.REMUX.AVC.DTS-HD.MA5.1-NAN0.mkv`
  assert.equal(episodeFromFilename(scott('07.2.Scott.2.Pilgrim'))?.episode, 7)
  assert.equal(episodeFromFilename('Space.Brothers.S01EP13.3-D Ant.1080p.Remux.AVC.FLAC2.0.mkv')?.episode, 13)
  assert.equal(
    episodeRangeLabel(
      [
        ...['01.Scott.Pilgrims.Precious.Little.Life', '02.A.League.of.Their.Own', '03.Ramona.Rents.a.Video'],
        ...['04.Whatever', '05.Lights.Camera.Sparks', '06.WHODIDIT', '07.2.Scott.2.Pilgrim'],
        '08.The.World.vs.Scott.Pilgrim',
      ].map(scott),
    ),
    'Eps 1–8',
  )
  assert.equal(episodeFromFilename('Show.S01E11.5.1080p.BluRay.mkv')?.episode, 11.5)
  assert.equal(episodeFromFilename("Kuroko's Basketball - S01E22.5 - Tip Off (Hi10 1080p BD).mkv")?.episode, 22.5)
  assert.equal(episodeFromFilename('Show - S01E13.1 [1080p].mkv')?.episode, 13.1)
  for (const name of ['[Group] Show - 05 - The 7 Sins [1080p].mkv', '[Group] Show 05 The 7 Sins [1080p].mkv'])
    assert.deepEqual(episodeFromFilename(name), { season: null, episode: 5, explicit: false }, name)
})

test('years, resolutions, codecs and bit depths outside brackets are not episode numbers', () => {
  for (const name of [
    'Fate.stay.night.Heavens.Feel.I.Presage.Flower.2017.1080p.BluRay.Opus5.1.H.265-LYS1TH3A.mkv',
    'Mobile.Suit.Gundam.SEED.Special.Edition.I.The.Empty.Battlefield.2004.1080p.BluRay.FLAC.2.0.x264-Kitsune.mkv',
    '[Arid] Puella Magi Madoka Magica the Movie Part III Rebellion (BDRip 1920x1080 HEVC FLAC) [1041AED1].mkv',
    'Sailor Moon R The Movie [1080p_Hi10P_Blu-Ray_FLAC] [Hark0n] [361490E1].mkv',
    '[Group] Some Movie [BD 1080p HEVC Main 10].mkv',
    'Some.Movie.1080p.BluRay.10-bit.x265.DTS-HD.MA.5.1-GROUP.mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
})

test('a title that merely contains "nced" or "ncop" is not taken for a creditless ending or opening', () => {
  const sentenced = (episode: number) =>
    `Sentenced.to.Be.a.Hero.S01E${String(episode).padStart(2, '0')}.1080p.BluRay.HEVC.Dual-Audio.Opus.2.0-Sylvar.mkv`
  assert.deepEqual(episodeFromFilename(sentenced(1)), { season: 1, episode: 1, explicit: true })
  assert.equal(episodeRangeLabel(Array.from({ length: 12 }, (_, index) => sentenced(index + 1))), 'Eps 1–12')
  assert.equal(episodeFromFilename('[Group] Advanced Syncopation - 05 [1080p].mkv')?.episode, 5)
  for (const name of [
    '[WAP] Tomo-chan Is a Girl! - NCED (BD Remux 1080p AVC FLAC).mkv',
    '[YURI] White Album [NCOP02](BD 720p x264 10bit FLAC).mkv',
    'Bonus.NCOP.S01E40.mkv',
    '[Group]_Show_NCED_01_(1080p).mkv',
    '[Group] Show - ncop1 [BD].mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
})

test('a creditless opening, ending or cut of an episode is never an episode, however it is named', () => {
  for (const name of [
    '[YURI] To Aru Majutsu no Index - Creditless ED ep24 [BDRip 1920x1080 x264 10 bit FLAC].mkv',
    '[OZR] Code Geass Lelouch of the Rebellion R2 (Creditless ED 2 ep 25 ver) [BDrip 1920x1080 x264 FLAC].mkv',
    '[Lulu] Heavy Object (Creditless ED) Ep.24 [BD 1080p Hi10 FLAC].mkv',
    'Ginga Eiyuu Densetsu - 01 Creditless Opening [BDRip 1440x1080 x264 FLAC].mkv',
    '[ReDone] To Heart ~Remember My Memories~ Clean ED Episode 13 (DVD) [2FEEB879].mkv',
    "[OZC]Mobile Suit Gundam Wing Blu-ray Box 'Clean OP 1 Ver. A'.mkv",
    'Textless Ep01 Opening.mkv',
    '[npz] Witch Craft Works - NC ED 1 (JP BD REMUX, 1080p) [785D1C13].mkv',
    '[RASETSU]_Gakusen_Toshi_Asterisk_-_S01_EP01_NC-Prologue_(BD_1080p_Hi10_FLACx2)_[F399CA5B].mkv',
    '[sam] Zombie Land Saga Revenge - 12 (NC) [BD 1080p FLAC] [62D4CB35].mkv',
    '[Asakura] Tensei Shitara Slime Datta Ken 2nd Season 48 (NC Ver.) [BDRip 1920x1080 x265 10bit FLAC] [8E217FFC].mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
  assert.equal(episodeFromFilename('[NC-Raws] Show - 05 (B-Global 1920x1080 HEVC AAC MKV) [0A1B2C3D].mkv')?.episode, 5)
  assert.equal(episodeFromFilename('Clean.Freak.Aoyama-kun.S01E03.1080p.CR.WEB-DL.AAC2.0.x264-eldon.mkv')?.episode, 3)
})

test('a number that follows a word for bonus material is no episode number', () => {
  for (const name of [
    '[WBDP] ED - 4 [BD][1080p-FLAC] [5B7B832B].mkv',
    '[WBDP] S1 - OP - 2 [BD][1080p-FLAC-FLAC][HEVC] [69B4239A].mkv',
    'Ending 2.mkv',
    'Opening 01.mkv',
    'Vol. 1.mkv',
    'CM - 01.mkv',
    'PV - 02.mkv',
    '[npz] Katsute Kami Datta Kemono-Tachi E - Menu 4 (JP BD REMUX, 1080p) [DF7A5E90].mkv',
    '[Raws-Maji] Rifle is Beautiful - BDMenu 04 [BDRip 3840x2160 FFV1 FLAC].mkv',
    '[MTBB] Odd Taxi Audio Dramas - 07 [BEDD64E5].mkv',
    '[tlacatlc6] Ao no Exorcist Vol. 02 Promo 1 (BD 1920x1080 x264 FLAC) [6DC65A3C].mkv',
    '[Raws-Maji] Lapis ReLiGHTs - MV 01 (Ao no Shodou by supernova) [BDRip 1920x1080 HEVC AAC].mkv',
    '[sam] SK8 the Infinity - Episode 01 Preview [BD 1080p FLAC] [9B5E3969].mkv',
    '[ANE] Yosuga no Sora - Ep07 Preview (Sora ver) [BDRip 1080p x264 FLAC] [449DA964].mkv',
    '[Orphan] Shirokuma Cafe Special - EP26 Picture Drama (BD 720p) [B575D62B].mkv',
  ])
    assert.equal(episodeFromFilename(name), null, name)
  const episodes: Array<[string, number]> = [
    ['[Pog42] Takt Op. Destiny - S01E05 (BD 1080p HEVC Opus) [Dual-Audio].mkv', 5],
    ['[KH] Shirobako - 03 - No Recap Episode for Me.mkv', 3],
    ['[Group] Show - 08 - The Opening Act [1080p].mkv', 8],
    ['Show.S01E04.Preview.of.Doom.1080p.BluRay.mkv', 4],
    ['[Group] Interviews with Monster Girls - 02 [BD 1080p].mkv', 2],
  ]
  for (const [name, episode] of episodes) assert.equal(episodeFromFilename(name)?.episode, episode, name)
})

test("a group's own season tag ahead of the number names the season, and stays out of the series title", () => {
  const tagged: Array<[string, number, number]> = [
    ['[Pookie] Golden Kamuy S2 - 12 [BD 1600x900 x264 FLAC] [AAC9397D].mkv', 2, 12],
    ['[MTBB] Mob Psycho 100 S2 - 01 (BD 1080p) [A1B2C3D4].mkv', 2, 1],
    ['[KH] Baka and Test S1 - 07 - Me, Shouko, and Kisaragi Grand Park.mkv', 1, 7],
    ['[WBDP] S2 - 01 - A Walk on the Gourmet Side [BD][1080p-FLAC][HEVC] [432F8336].mkv', 2, 1],
    ['[SubsPlease] Kingdom S4 - 26v2 (1080p) [97431C45].mkv', 4, 26],
  ]
  for (const [name, season, episode] of tagged)
    assert.deepEqual(episodeFromFilename(name), { season, episode, explicit: false }, name)
  assert.equal(episodeTitle('[Pookie] Golden Kamuy S2 - 12 [BD 1600x900 x264 FLAC] [AAC9397D].mkv'), 'Golden Kamuy')
  assert.equal(episodeTitle('[MTBB] Mob Psycho 100 S2 - 01 (BD 1080p) [A1B2C3D4].mkv'), 'Mob Psycho 100')
  assert.equal(episodeFromFilename('[Okay-Subs] Assassination Classroom S1 - OVA [22DF575B].mkv'), null)
})

test('a version behind the number is read in every way of writing an episode', () => {
  assert.equal(episodeFromFilename('Show - 05V2 [1080p].mkv')?.episode, 5)
  const versioned: Array<[string, ReturnType<typeof episodeFromFilename>]> = [
    [
      "Watashi ni Tenshi ga Maiorita! - 0x01v2 - You Never Let Us Down - Always Growing Closer - Let's Change You Into This! - I'm Your Big Sister [BD-1080p x265 FLAC2.0] [Smoke] [4BC43008].mkv",
      { season: 0, episode: 1, explicit: true },
    ],
    ['Show - 1x05av2 - Title [1080p].mkv', { season: 1, episode: 5, explicit: true, piece: 'a' }],
    ['Show - Episode 05av2 [1080p].mkv', { season: null, episode: 5, explicit: true, piece: 'a' }],
    ['Show - E05bv2 [1080p].mkv', { season: null, episode: 5, explicit: true, piece: 'b' }],
    ['Show.S01E14v2-E15v2.1080p.mkv', { season: 1, episode: 14, explicit: true, last: 15 }],
    ['[Group] Show - 109v2 - 110v2 [1080p].mkv', { season: null, episode: 109, explicit: false, last: 110 }],
    ['[Group][Show][01-02v2][1080p].mkv', { season: null, episode: 1, explicit: false, last: 2 }],
  ]
  for (const [name, episode] of versioned) assert.deepEqual(episodeFromFilename(name), episode, name)
  const none = [
    'Show (1920x1080v2).mkv',
    'Show 16x9v2 [1080p].mkv',
    'Show 1x05vs06 [1080p].mkv',
    'Show 0x01v2x [BD].mkv',
  ]
  for (const name of none) assert.notEqual(episodeFromFilename(name)?.explicit, true, name)
  assert.equal(episodeFromFilename('Show S01E14v2 - E15 [1080p].mkv')?.last, undefined)
})

test('a label with a space or a dash between its season and its episode names both', () => {
  for (const label of ['S01 E05', 'S01 - E05', 'S01_-_E05'])
    assert.deepEqual(episodeFromFilename(`Show ${label} [1080p].mkv`), { season: 1, episode: 5, explicit: true }, label)
})

test("an episode number set apart by dashes is read before a number in the episode's title", () => {
  const names: [string, number, string][] = [
    ['[Group] Gatchaman Crowds Insight - 04 - 262 [1080p].mkv', 4, 'Gatchaman Crowds Insight'],
    ['Naruto Shippuden - 290 - Power - Episode 1.mkv', 290, 'Naruto Shippuden'],
    ['[Group] 86 - 05 - Title [1080p].mkv', 5, '86'],
  ]
  for (const [name, episode, title] of names) {
    assert.deepEqual(episodeFromFilename(name), { season: null, episode, explicit: false }, name)
    assert.equal(episodeTitle(name), title)
  }
})

test("a loose number before a bracketed one is the title's", () => {
  const episodes: [string, number][] = [
    ['[VCB-Studio] WHITE ALBUM 2 [05][Ma10p_1080p][x265_flac].mkv', 5],
    ['[VCB-Studio] Mob Psycho 100 [03][Ma10p_1080p].mkv', 3],
    ['[Group] Show 05 [720].mkv', 5],
    ['[Group] Show S2 - 08 [20].mkv', 8],
  ]
  for (const [name, episode] of episodes) assert.equal(episodeFromFilename(name)?.episode, episode, name)
})

test('a file of two episodes names both', () => {
  const doubles: Array<[string, number | null, number, number, boolean]> = [
    [
      '[hchcsen] Mobile Suit Gundam SEED HD Remaster S01E14-E15 [BD Remux Dual Audio 1080p AVC 2xFLAC AC3].mkv',
      1,
      14,
      15,
      true,
    ],
    ['Show.S01E01E02.1080p.BluRay.mkv', 1, 1, 2, true],
    ['Show - S01E01-02 [1080p].mkv', 1, 1, 2, true],
    ['Show - S01E01+E02 [1080p].mkv', 1, 1, 2, true],
    ['Show.S01E01-S01E02.1080p.mkv', 1, 1, 2, true],
    ['Show S01E01 E02 [1080p].mkv', 1, 1, 2, true],
    ['Free!.S00E05-E07.1080p.BluRay.Remux.AVC.FLAC2.0.Dual.Audio-RUDY.mkv', 0, 5, 7, true],
    ['[aro] Hourou Musuko - 10+11 [BD 1080p HEVC FLAC].mkv', null, 10, 11, false],
    ['[Kagura] Urusei Yatsura - 045&046 [BDRip 1280x960 x264 Hi10P FLAC].mkv', null, 45, 46, false],
    ['[CBT] Gintama 001-002 [DVDrip 760x576 x264 FLAC].mkv', null, 1, 2, false],
    [
      '[A&C] Dragon Ball Super - 109 - 110 [TV Broadcasting Special Ver.] [BDRip 1080p] [F777FC52].mkv',
      null,
      109,
      110,
      false,
    ],
  ]
  for (const [name, season, episode, last, explicit] of doubles)
    assert.deepEqual(episodeFromFilename(name), { season, episode, explicit, last }, name)
  const singles: Array<[string, number]> = [
    ['[Arid] Death Note - 36 - 1.28 [D75E7E4C].mkv', 36],
    ['Mugen no Juunin - 07 - 3 ways [WIP] [F72083A7].mkv', 7],
    ['S01E23-100 Spectacular Dances.mkv', 23],
    ['[Group] Show - 09 - 10 Years Later [1080p].mkv', 9],
    ['Show.S01E01END.mkv', 1],
    ['Show - S01E01-S02E02 [1080p].mkv', 1],
    ['Show.S01E01-02nd.Chance.mkv', 1],
  ]
  for (const [name, episode] of singles) {
    assert.equal(episodeFromFilename(name)?.episode, episode, name)
    assert.equal(episodeFromFilename(name)?.last, undefined, name)
  }
  assert.equal(
    episodeRangeLabel(['[aro] Hourou Musuko - 09 [BD].mkv', '[aro] Hourou Musuko - 10+11 [BD].mkv']),
    'Eps 9–11',
  )
})
