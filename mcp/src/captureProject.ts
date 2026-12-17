/**
 * MCP-Clients schreiben Projektnamen oft mit Leerzeichen (`+Move to Berlin`), obwohl die
 * Erfassungs-Syntax `+Move_to_Berlin` verlangt. Ohne Hilfe legt der Parser dann ein Projekt
 * „Move“ an und schiebt „to Berlin“ in den Titel. Hier wird ein `+…`-Token gegen die
 * vorhandenen Projekte aufgelöst, wenn der Rest des Namens direkt danach im Text steht oder
 * das Token das erste Wort genau eines vorhandenen Projekts ist.
 */

const MARKER_START = /^[@+#!>]/;
const PROJECT_TOKEN = /^\+\p{L}/u;

/** Nur Titel, die sich als `+Name_mit_Unterstrichen` auch wieder in den Namen zurücklesen lassen. */
function usableTitle(title: string): boolean {
  return title !== '' && !title.includes('_');
}

export function resolveProjectInText(text: string, projectTitles: readonly string[]): string {
  const tokens = text.split(/\s+/).filter((token) => token !== '');
  // Der Parser nimmt das letzte `+…`-Token als Projekt.
  let projectIndex = -1;
  for (let i = 0; i < tokens.length; i++) {
    if (PROJECT_TOKEN.test(tokens[i]!)) projectIndex = i;
  }
  if (projectIndex === -1) return text;

  const titles = projectTitles.filter(usableTitle);
  const first = tokens[projectIndex]!.slice(1).replace(/_/g, ' ');
  const key = (value: string): string => value.toLowerCase();

  // Schon eindeutig: exakter Name, nichts zu tun.
  if (titles.some((title) => key(title) === key(first))) return text;

  // Längster Treffer aus dem Token plus den folgenden Wörtern (bis zum nächsten Marker).
  let best: { end: number; title: string } | null = null;
  const words = [first];
  for (let i = projectIndex + 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (MARKER_START.test(token)) break;
    words.push(token);
    const candidate = key(words.join(' '));
    const match = titles.find((title) => key(title) === candidate);
    if (match !== undefined) best = { end: i, title: match };
  }
  if (best !== null) {
    const replacement = `+${best.title.replace(/\s+/g, '_')}`;
    const next = [...tokens.slice(0, projectIndex), replacement, ...tokens.slice(best.end + 1)];
    return next.join(' ');
  }

  // Nur das erste Wort genannt: übernehmen, wenn es zu genau einem Projekt passt.
  const prefix = `${key(first)} `;
  const matches = titles.filter((title) => key(title).startsWith(prefix));
  if (matches.length === 1) {
    const replacement = `+${matches[0]!.replace(/\s+/g, '_')}`;
    tokens[projectIndex] = replacement;
    return tokens.join(' ');
  }

  return text;
}
