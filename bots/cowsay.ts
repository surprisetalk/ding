import { type Api, mentionResponderBot, resolveTextContent } from "../bots.ts";

const ANIMALS: Record<string, string> = {
  cow: `        \\   ^__^
         \\  (oo)\\_______
            (__)\\       )\\/\\
                ||----w |
                ||     ||`,
  tux: `       \\
        \\
         .--.
        |o_o |
        |:_/ |
       //   \\ \\
      (|     | )
     /'\\_   _/\`\\
     \\___)=(___/`,
  stegosaurus: `        \\                             .       .
         \\                           / \`.   .' "
          \\                  .---.  <    > <    >  .---.
           \\                 |    \\  \\ - ~ ~ - /  /    |
         _____          ..-~             ~-..-~
        |     |   \\~~~\\.'                    \`./~~~/
       ---------   \\__/                        \\__/
      .'  O    \\     /               /       \\  "
     (_____,    \`._.'               |         }  \\/~~~/
      \`----.          /       }     |        /    \\__/
            \`-.      |       /      |       /      \`. ,~~|
                ~-.__|      /_ - ~ ^|      /- _      \`..-'
                     |     /        |     /     ~-.     \`-a]~-]~.
                     |_____|        |_____|         ~ - . _ _'-'`,
  dragon: `      \\                    / \\  //\\
       \\    |\\___/|      /   \\//  \\\\
            /0  0  \\__  /    //  | \\ \\
           /     /  \\/_/    //   |  \\  \\
           @_^_@'/   \\/_   //    |   \\   \\
           //_^_/     \\/_ //     |    \\    \\
        ( //) |        \\///      |     \\     \\
      ( / /) _|_ /   )  //       |      \\     _\\
    ( // /) '/,_ _ _/  ( ; -.    |    _ _\\.-~        .-~~~^-.
  (( / / )) ,-{        _      \`-.|.-~-.           .~         \`.
 (( // / ))  '/\\      /                 ~-. _ .-~      .-~^-.  \\
 (( /// ))      \`.   {            }                   /      \\  \\
  (( / ))     .----~-.\\        \\-'                 .~         \\  \`. \\^-.
             ///.----..>        \\             _ -~             \`.  ^-\`  ^-_
               ///-._ _ _ _ _ _ _}^ - - - - ~                     ~-- ,.-~`,
};

// createPost rejects a body over 4096 code points. 1000 code points wrapped at WIDTH, plus the largest animal, fit.
const WIDTH = 36, MAX_TEXT = 1000;
const len = (s: string) => [...s].length;

function cowsay(text: string, animalKey: string): string {
  const cs = [...text.trim()];
  const capped = cs.length > MAX_TEXT ? cs.slice(0, MAX_TEXT).join("") + "…" : text;
  const lines = [""];
  // Each match is a word, or a WIDTH-long piece of a longer word such as a URL.
  for (const word of capped.match(new RegExp(`\\S{1,${WIDTH}}`, "gu")) ?? []) {
    const line = lines[lines.length - 1];
    if (!line) lines[lines.length - 1] = word;
    else if (len(line) + 1 + len(word) > WIDTH) lines.push(word);
    else lines[lines.length - 1] = `${line} ${word}`;
  }
  const maxLen = Math.max(...lines.map(len));
  const bubble = lines.map((l, i) => {
    const [left, right] = lines.length === 1 ? "<>" : i === 0 ? "/\\" : i === lines.length - 1 ? "\\/" : "||";
    return `${left} ${l}${" ".repeat(maxLen - len(l))} ${right}`;
  });
  return [` ${"_".repeat(maxLen + 2)}`, ...bubble, ` ${"-".repeat(maxLen + 2)}`, ANIMALS[animalKey]].join("\n");
}

const ANIMAL_KEYS = Object.keys(ANIMALS);

export default (api: Api) =>
  mentionResponderBot(api, {
    max: 5,
    respond: async (p) => cowsay(await resolveTextContent(api, p), ANIMAL_KEYS[p.cid % ANIMAL_KEYS.length]),
  });
