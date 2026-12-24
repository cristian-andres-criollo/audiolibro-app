package com.criollo.audiolibro;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Convierte texto en español (acento latinoamericano: seseo, yeísmo) a fonemas IPA al estilo de espeak-ng «es-419»,
 * que es lo que esperan las voces Piper. sherpa-onnx 2.x ya no trae espeak, así que la app lo hace con reglas:
 * el español se escribe casi como se pronuncia.
 */
final class SpanishG2P {

    private SpanishG2P() { }

    /** Palabras que se dicen sin acento dentro de la frase. */
    private static final Set<String> UNSTRESSED = new HashSet<>(Arrays.asList(
            "el", "la", "los", "las", "lo", "de", "del", "a", "al", "en", "con", "por", "que", "se", "me", "te", "le",
            "les", "nos", "os", "y", "e", "o", "u", "ni", "mi", "mis", "tu", "tus", "su", "sus", "sin", "si", "pues",
            "cual", "cuales", "quien", "quienes", "mas", "tan"));

    /** Palabras con acento secundario (más suave). */
    private static final Set<String> SECONDARY = new HashSet<>(Arrays.asList(
            "pero", "para", "porque", "aunque", "sobre", "entre", "hasta", "desde", "hacia", "según", "mientras",
            "cuando", "donde", "como"));

    private static final String VOWELS = "aeiouáéíóúü";

    static String toIpa(String text) {
        List<String> tokens = tokenize(text);
        StringBuilder out = new StringBuilder();
        boolean pause = true;     // inicio de frase o tras signo: b, d, g suenan oclusivas
        char prevLast = ' ';      // último fonema de la palabra anterior
        for (String tok : tokens) {
            if (tok.length() == 1 && ",.;:?!".indexOf(tok.charAt(0)) >= 0) {
                trimSpace(out);
                out.append(tok).append(' ');
                pause = true;
                continue;
            }
            String w = word(tok, pause, prevLast);
            if (w.isEmpty()) continue;
            // La n final se adapta a la palabra que sigue: «un banco» → um, «un gato» → uŋ.
            char first = firstPhone(w);
            if (out.length() > 1 && out.charAt(out.length() - 2) == 'n' && out.charAt(out.length() - 1) == ' ') {
                if ("bpβ".indexOf(first) >= 0 || first == 'f') out.setCharAt(out.length() - 2, 'm');
                else if ("kɡxɣ".indexOf(first) >= 0) out.setCharAt(out.length() - 2, 'ŋ');
            }
            out.append(w).append(' ');
            prevLast = lastPhone(w);
            pause = false;
        }
        trimSpace(out);
        return out.toString();
    }

    private static void trimSpace(StringBuilder b) {
        while (b.length() > 0 && b.charAt(b.length() - 1) == ' ') b.setLength(b.length() - 1);
    }

    private static char firstPhone(String w) {
        for (int i = 0; i < w.length(); i++) {
            char c = w.charAt(i);
            if (c != 'ˈ' && c != 'ˌ') return c;
        }
        return ' ';
    }

    private static char lastPhone(String w) {
        for (int i = w.length() - 1; i >= 0; i--) {
            char c = w.charAt(i);
            if (c != 'ˈ' && c != 'ˌ') return c;
        }
        return ' ';
    }

    private static List<String> tokenize(String text) {
        List<String> out = new ArrayList<>();
        String t = Normalizer.normalize(text, Normalizer.Form.NFC).toLowerCase(new Locale("es"));
        StringBuilder cur = new StringBuilder();
        for (int i = 0; i < t.length(); i++) {
            char c = t.charAt(i);
            if (Character.isLetter(c)) {
                cur.append(c);
                continue;
            }
            if (cur.length() > 0) { out.add(cur.toString()); cur.setLength(0); }
            if (c == '¿' || c == '¡' || c == '«' || c == '»' || c == '"' || c == '“' || c == '”') continue;
            if (c == '—' || c == '–' || c == '(' || c == ')') { out.add(","); continue; }
            if (c == '…') { out.add("."); continue; }
            if (",.;:?!".indexOf(c) >= 0) out.add(String.valueOf(c));
            else if (Character.isDigit(c)) out.add(String.valueOf(c)); // por si quedó algún número suelto
        }
        if (cur.length() > 0) out.add(cur.toString());
        // Quita signos repetidos o al principio.
        List<String> clean = new ArrayList<>();
        for (String s : out) {
            boolean punct = s.length() == 1 && ",.;:?!".indexOf(s.charAt(0)) >= 0;
            if (punct && (clean.isEmpty() || isPunct(clean.get(clean.size() - 1)))) continue;
            clean.add(s);
        }
        return clean;
    }

    private static boolean isPunct(String s) {
        return s.length() == 1 && ",.;:?!".indexOf(s.charAt(0)) >= 0;
    }

    private static boolean isVowel(char c) {
        return VOWELS.indexOf(c) >= 0;
    }

    private static boolean isStrong(char c) {
        return "aeoáéíóú".indexOf(c) >= 0; // í y ú acentuadas cuentan como fuertes (hiato)
    }

    private static char plain(char c) {
        switch (c) {
            case 'á': return 'a';
            case 'é': return 'e';
            case 'í': return 'i';
            case 'ó': return 'o';
            case 'ú': case 'ü': return 'u';
            default: return c;
        }
    }

    /** Núcleos vocálicos: [inicio, fin) de cada grupo de vocales que forma una sílaba. */
    private static List<int[]> nuclei(String w) {
        List<int[]> out = new ArrayList<>();
        int i = 0;
        while (i < w.length()) {
            if (!isVowel(w.charAt(i)) || (w.charAt(i) == 'u' && i > 0 && (w.charAt(i - 1) == 'q' || (w.charAt(i - 1) == 'g'
                    && i + 1 < w.length() && "eéií".indexOf(w.charAt(i + 1)) >= 0)))) {
                i++;
                continue;
            }
            int start = i;
            int j = i + 1;
            while (j < w.length() && isVowel(w.charAt(j))) {
                char a = w.charAt(j - 1), b = w.charAt(j);
                // Dos vocales fuertes = hiato (dos sílabas), igual que una débil con tilde.
                if (isStrong(a) && isStrong(b)) break;
                if ("íú".indexOf(a) >= 0 || "íú".indexOf(b) >= 0) break;
                j++;
            }
            out.add(new int[] { start, j });
            i = j;
        }
        return out;
    }

    /** Índice (dentro de la palabra) de la vocal que lleva el acento, o -1 si la palabra va sin acento. */
    private static int stressedVowel(String w, List<int[]> nuc) {
        if (nuc.isEmpty()) return -1;
        for (int i = 0; i < w.length(); i++) if ("áéíóú".indexOf(w.charAt(i)) >= 0) return i;
        int syl;
        char last = w.charAt(w.length() - 1);
        if (nuc.size() == 1) syl = 0;
        else if (isVowel(last) || last == 'n' || last == 's') syl = nuc.size() - 2;
        else syl = nuc.size() - 1;
        if (last == 'y' && nuc.size() > 1) syl = nuc.size() - 1; // «estoy», «virrey»
        int[] n = nuc.get(syl);
        // En un diptongo el acento va en la vocal fuerte.
        for (int k = n[0]; k < n[1]; k++) if (isStrong(w.charAt(k))) return k;
        return n[1] - 1;
    }

    private static String word(String w, boolean pause, char prevLast) {
        if (w.length() == 1 && Character.isDigit(w.charAt(0))) return "";
        if (w.equals("y")) return "i";
        if (w.equals("méxico") || w.equals("mexico")) w = "méjico";
        else if (w.startsWith("mexican")) w = "mej" + w.substring(3);
        else if (w.equals("texas")) w = "tejas";
        else if (w.equals("oaxaca")) w = "oajaca";

        if (w.endsWith("mente") && w.length() > 7) {
            // Adverbios: «rápidamente» = «rápida» + «mente», con dos acentos.
            String base = word(w.substring(0, w.length() - 5), pause, prevLast);
            String tail = word("mente", false, lastPhone(base));
            return base + tail;
        }
        List<int[]> nuc = nuclei(w);
        int stress = UNSTRESSED.contains(w) ? -1 : stressedVowel(w, nuc);
        String mark = SECONDARY.contains(w) ? "ˌ" : "ˈ";
        // Palabras largas: acento suave en la primera sílaba si el fuerte va dos o más sílabas después.
        int secondary = -1;
        if (stress >= 0 && mark.equals("ˈ")) {
            int sNuc = 0;
            for (int k = 0; k < nuc.size(); k++) if (stress >= nuc.get(k)[0] && stress < nuc.get(k)[1]) sNuc = k;
            if (sNuc >= 2) {
                int[] f = nuc.get(0);
                secondary = f[0];
                for (int k = f[0]; k < f[1]; k++) if (isStrong(w.charAt(k))) { secondary = k; break; }
            }
        }

        StringBuilder o = new StringBuilder();
        int n = w.length();
        for (int i = 0; i < n; i++) {
            char c = w.charAt(i);
            char next = i + 1 < n ? w.charAt(i + 1) : ' ';
            char prev = i > 0 ? w.charAt(i - 1) : ' ';
            char prevPhone = o.length() > 0 ? lastPhone(o.toString()) : (pause ? ' ' : prevLast);
            boolean afterNasal = prevPhone == 'n' || prevPhone == 'm' || prevPhone == 'ŋ';
            boolean stopCtx = (o.length() == 0 && pause) || afterNasal;

            if (i == stress) o.append(mark);
            else if (i == secondary) o.append('ˌ');
            if (isVowel(c)) {
                char p = plain(c);
                boolean prevV = i > 0 && isVowel(prev) && !(prev == 'u' && i > 1 && (w.charAt(i - 2) == 'q' || w.charAt(i - 2) == 'g') && "eéií".indexOf(c) >= 0);
                boolean nextV = i + 1 < n && isVowel(next);
                boolean glide = (c == 'i' || c == 'u' || c == 'ü') && i != stress;
                if (c == 'u' && (prev == 'q' || (prev == 'g' && "eéií".indexOf(next) >= 0))) continue; // «que», «guerra»
                if (glide && nextV && sameNucleus(nuc, i, i + 1)) { o.append(p == 'i' ? 'j' : 'w'); continue; }
                if (glide && prevV && isStrong(prev) && sameNucleus(nuc, i - 1, i)) { o.append(p == 'i' ? 'ɪ' : 'ʊ'); continue; }
                if (p == 'e' && i == stress && closedSyllable(w, i)) { o.append('ɛ'); continue; }
                o.append(p);
                continue;
            }
            switch (c) {
                case 'b': case 'v':
                    o.append(stopCtx ? 'b' : 'β');
                    break;
                case 'd':
                    o.append(stopCtx || prevPhone == 'l' || i == n - 1 ? 'd' : 'ð');
                    break;
                case 'g':
                    if ("eéií".indexOf(next) >= 0) o.append('x');
                    else o.append(stopCtx ? 'ɡ' : 'ɣ');
                    break;
                case 'c':
                    if (next == 'h') { o.append("tʃ"); i++; }
                    else if ("eéií".indexOf(next) >= 0) o.append('s');
                    else o.append('k');
                    break;
                case 'q': o.append('k'); break;
                case 'z': o.append('s'); break;
                case 'j': o.append('x'); break;
                case 'h': break;
                case 'ñ': o.append('ɲ'); break;
                case 'l':
                    if (next == 'l') { o.append('ʝ'); i++; } else o.append('l');
                    break;
                case 'y':
                    if (i == n - 1 && i > 0 && isVowel(prev)) o.append(prev == 'u' ? 'j' : 'ɪ');
                    else o.append('ʝ');
                    break;
                case 'r':
                    if (next == 'r') { o.append('r'); i++; }
                    else if (i == 0 || prev == 'n' || prev == 'l' || prev == 's') o.append('r');
                    else o.append('ɾ');
                    break;
                case 'n':
                    if ("bvpm".indexOf(next) >= 0 || next == 'f') o.append('m');
                    else if ("kgqj".indexOf(next) >= 0 || (next == 'c' && "eéií".indexOf(i + 2 < n ? w.charAt(i + 2) : ' ') < 0)) o.append('ŋ');
                    else o.append('n');
                    break;
                case 'x':
                    o.append(i == 0 ? "s" : "ks");
                    break;
                case 'w': o.append('w'); break;
                case 'k': o.append('k'); break;
                default:
                    if (c >= 'a' && c <= 'z') o.append(c);
            }
        }
        return o.toString();
    }

    /** La vocal en i cierra sílaba: le siguen dos consonantes que no forman grupo (como «nt», «rm», «st»), o x/j. */
    private static boolean closedSyllable(String w, int i) {
        if (i + 1 >= w.length()) return false;
        char a = w.charAt(i + 1);
        if (a == 'x' || a == 'j') return true;
        if (i + 2 >= w.length()) return false;
        char b = w.charAt(i + 2);
        if (isVowel(a) || isVowel(b)) return false;
        String pair = "" + a + b;
        // Como espeak: la e se abre ante n + consonante («acento», «gente») o ante j/x («México»).
        return a == 'n' && b != 'h';
    }

    private static boolean sameNucleus(List<int[]> nuc, int a, int b) {
        for (int[] x : nuc) if (a >= x[0] && b < x[1]) return true;
        return false;
    }
}
