// Viral Shorts shown on the home wall next to your own Slayer clips.
// Thumbnails load straight from YouTube (oar2.jpg is the 9:16 frame); each tile credits the channel.
// To add one: the id is the part after /shorts/; title and channel come from
// https://www.youtube.com/oembed?url=https://www.youtube.com/shorts/<id>&format=json

export type Short = { id: string; title: string; channel: string };

export const SHOWCASE: Short[] = [
  { id: 'hCkFJpCKLSg', title: 'Kai & Ray Trolling Cudi! 🤣', channel: '@NotSnickerly' },
  { id: 'Cn-egm6GUss', title: 'Rakai Thought Dezz Likes His Shoes! 😭🤣', channel: '@NotSnickerly' },
  { id: '51o474KCDlE', title: 'Tylil Really Got Half 6ixers and Knicks Jersey! 😭🤣', channel: '@NotSnickerly' },
  { id: 'GXpvD09d5-U', title: 'Agent Is Always Getting Full! 💀😭', channel: '@DaPlug.' },
  { id: '-Vf4-Wd9F6E', title: 'Ray Did Not Want To Walk Kai Cenat Vivet Show After Getting Leaked! 💀😭', channel: '@DaPlug.' },
  { id: 'BtFNzXabhmI', title: 'Kai Cenat Realised DDG Does Not Have YouTube Premium! 😭', channel: '@DaPlug.' },
  { id: '4XKsw88EIc0', title: 'IShowSpeed Shows Love To Kai Cenat After His Vivet Debut Show! ❤️', channel: '@DaPlug.' },
  { id: 'poyBMM4BRAk', title: 'Kai Cenat & BruceDropEmOff Are Back! 👀🔥', channel: '@DaPlug.' },
];

export const shortThumb = (id: string) => `https://i.ytimg.com/vi/${id}/oar2.jpg`;
