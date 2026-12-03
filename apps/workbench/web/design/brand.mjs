// Junction's existing identity, kept as one geometric source for every size.
// Wordmarks and the browser icon retain their established warm colors.
const letters = [
  'M7 7h20v26c0 7-4 11-11 11h-2C7 44 3 40 3 34',
  'M39 21v12c0 7 4 11 11 11s11-4 11-11V21',
  'M73 44V21h11c7 0 11 4 11 11v12',
  'M129 21h-10c-7 0-11 4-11 11v1c0 7 4 11 11 11h10',
  'M143 11v22c0 7 4 11 11 11h3M136 21h20',
  'M168 21v23',
  'M192 21h2c7 0 11 4 11 11v1c0 7-4 11-11 11h-2c-7 0-11-4-11-11v-1c0-7 4-11 11-11Z',
  'M218 44V21h11c7 0 11 4 11 11v12',
];
const turn = 'M0 34 31 24v26H0Z';
const colors = {
  dark: { ink: '#ece6dd', accent: '#d97757' },
  light: { ink: '#302b25', accent: '#c86643' },
};

export function wordmark(theme) {
  const { ink, accent } = colors[theme];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="248" height="48" viewBox="0 2 248 48" fill="none">
  <title>Junction</title>
  <defs>
    <clipPath id="j-turn"><path d="${turn}"/></clipPath>
    <clipPath id="n-turn"><path d="M229 15h16v20l-16-12Z"/></clipPath>
  </defs>
  <g stroke="${ink}" stroke-width="4.8" stroke-linecap="round" stroke-linejoin="round">
${letters.map(d => `    <path d="${d}"/>`).join('\n')}
  </g>
  <g stroke="${accent}" stroke-width="4.8" stroke-linecap="round" stroke-linejoin="round">
    <path clip-path="url(#j-turn)" d="${letters[0]}"/>
    <path clip-path="url(#n-turn)" d="${letters[7]}"/>
  </g>
  <circle cx="168" cy="10" r="3" fill="${accent}"/>
</svg>
`;
}

export function favicon() {
  const { ink, accent } = colors.light;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" fill="none">
  <title>Junction</title>
  <rect x="1" y="1" width="62" height="62" rx="16" fill="#f5f0e8"/>
  <!-- The wordmark's J, optically weighted for browser tabs. -->
  <defs><clipPath id="j-turn"><path d="${turn}"/></clipPath></defs>
  <g transform="translate(17 6)" stroke-width="6.2" stroke-linecap="round" stroke-linejoin="round">
    <path stroke="${ink}" d="${letters[0]}"/>
    <path stroke="${accent}" clip-path="url(#j-turn)" d="${letters[0]}"/>
  </g>
</svg>
`;
}
