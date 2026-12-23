const palette = ['#5B9E8D', '#548FBD', '#A385B6', '#C88F69', '#BC7D8B', '#7DA27A'];
/** One colour per person, the same in the chats and on the phone's incoming call screen. */
export function avatarColor(id: string): string {
  return palette[Array.from(id).reduce((sum, char) => sum + char.charCodeAt(0), 0) % palette.length]!;
}
