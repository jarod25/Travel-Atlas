export type ColorMode = 'trip' | 'transport';
const palette = ['#23617c', '#c16a3b', '#3c8765', '#71549b', '#bc5d75', '#b38b36'];

export function colorExpression(colorBy: ColorMode): unknown {
  if (colorBy === 'transport') {
    return [
      'match',
      ['get', 'transportMode'],
      'walking',
      '#31937b',
      'hiking',
      '#498c3d',
      'cycling',
      '#5a9f5f',
      'train',
      '#b56536',
      'metro',
      '#9a5b9f',
      'tram',
      '#b58a39',
      'car',
      '#52739a',
      'bus',
      '#6a8a9c',
      'taxi',
      '#aa7a61',
      'plane',
      '#507fc2',
      'boat',
      '#498fa2',
      'ferry',
      '#5399a8',
      '#657889',
    ];
  }
  // UUIDs use hexadecimal digits. A fixed expression works for features that
  // were never present in the overview, and does not change on filtering.
  return [
    'match',
    ['slice', ['to-string', ['get', 'tripId']], 0, 1],
    ...Array.from('0123456789abcdef').flatMap((digit, index) => [
      digit,
      palette[index % palette.length],
    ]),
    '#657889',
  ];
}
