import { useEffect, useRef, useState, type CSSProperties } from "react";
import { searchEmoji } from "./emojiSearch";
import { SKIN_SWATCHES, toned, useSkinTone } from "./skinTone";
import { updateSettings } from "./settings";
import { mediaUrl, type ImagePack, type PackImage } from "./backend";
import { t, type Key } from "./i18n";

// Curated per category for browsing; the search box covers every emoji by name (emojiSearch.ts).
const categories: { icon: string; name: Key; emojis: string }[] = [
  { icon: "😀", name: "emoji.smileys", emojis: "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😙 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🤧 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 💩 🤡 👻 👽 🤖" },
  { icon: "👍", name: "emoji.people", emojis: "👋 🤚 🖐️ ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💅 💪 🦾 🧠 👀 👁️ 👅 👄 👶 🧒 👦 👧 🧑 👨 👩 🧓 👴 👵 🙍 🙎 🙅 🙆 💁 🙋 🙇 🤦 🤷 🧑‍💻 👨‍💻 👩‍💻 🧑‍🏫 🧑‍🔬 🧑‍🚀 🦸 🦹 🧙 🧚 🧛 🧜 🧝 🚶 🏃 💃 🕺 👯 🧘 🛀 👫 👪" },
  { icon: "❤️", name: "emoji.symbols", emojis: "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💯 💢 💥 💫 💦 💨 💬 💭 💤 ✅ ☑️ ✔️ ❌ ❎ ➕ ➖ ➗ ❓ ❔ ❕ ❗ ‼️ ⁉️ ⚠️ 🚫 ⛔ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🟥 🟩 🟦 ⭐ 🌟 ✨ ⚡ 🔥 🎯 ♻️ 🔒 🔓 🔑 🔔 🔕 📌 📍 🏁 🚩 🆗 🆕 🆒 🆘 ℹ️ ▶️ ⏸️ ⏹️ ⏺️ ⏭️ ⏮️ 🔁 🔀" },
  { icon: "🎉", name: "emoji.activities", emojis: "🎉 🎊 🎈 🎁 🎀 🎂 🍰 🧁 🏆 🥇 🥈 🥉 🏅 🎖️ ⚽ 🏀 🏈 ⚾ 🎾 🏐 🏉 🎱 🏓 🏸 🥅 ⛳ 🏹 🎣 🥊 🥋 ⛸️ 🎿 🏂 🏋️ 🚴 🏊 🧗 🎮 🕹️ 🎲 ♟️ 🧩 🎯 🎳 🎭 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🎻 📸 🎟️" },
  { icon: "🍕", name: "emoji.food", emojis: "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🍆 🥔 🥕 🌽 🌶️ 🥒 🥦 🧄 🧅 🍄 🥜 🍞 🥐 🥖 🥨 🧀 🥚 🍳 🥞 🧇 🥓 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍦 🍩 🍪 🍫 🍬 🍭 ☕ 🍵 🧃 🥤 🍺 🍻 🥂 🍷 🍸 🍹 🧉 🍾" },
  { icon: "🌍", name: "emoji.nature", emojis: "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🦆 🦉 🐺 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🐬 🐳 🦈 🌵 🌲 🌳 🌴 🌱 🌿 🍀 🍁 🍂 🌷 🌹 🌻 🌼 🌸 🌍 🌙 ☀️ ⛅ 🌧️ ⛈️ ❄️ ☃️ 🌈 🌊 🚗 🚕 🚌 🚲 🛴 🚂 ✈️ 🚀 🛸 🚢 ⛵ 🏠 🏢 🏰 🗼 🗽 ⛺ 🏖️ 🏔️" },
  { icon: "💡", name: "emoji.objects", emojis: "⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 🖱️ 💾 💿 📷 📹 🎥 📞 ☎️ 📺 📻 ⏰ ⏳ 🔋 🔌 💡 🔦 🕯️ 💸 💵 💰 💳 💎 🔧 🔨 🛠️ ⚙️ 🧰 🧲 🔬 🔭 📡 💉 💊 🧪 🧬 🧹 🧺 🧻 🚪 🪑 🛏️ 🛒 🎒 👓 🕶️ 👔 👕 👖 👗 👟 👑 🎩 📦 📫 ✉️ 📧 📝 📄 📃 📑 📊 📈 📉 📅 📆 🗂️ 📁 📂 📚 📖 🔖 🔗 📎 ✂️ 🖊️ ✏️ 🔍" },
];

const RECENT_KEY = "Trixcomm.emoji.recent";
const loadRecent = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
  } catch {
    return [];
  }
};

export function EmojiPicker({ onPick, onClose, style, packs, account, onPickCustom }: {
  onPick: (emoji: string) => void; onClose: () => void; style?: CSSProperties;
  /** Custom emoji (MSC2545 packs), shown under ★. */
  packs?: ImagePack[]; account?: string; onPickCustom?: (image: PackImage) => void;
}) {
  const custom = (packs ?? []).flatMap((p) => p.images.filter((i) => i.emoticon));
  const ref = useRef<HTMLDivElement>(null);
  const [recent, setRecent] = useState(loadRecent);
  const [tab, setTab] = useState(recent.length ? -1 : 0);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<string[] | null>(null);
  useEffect(() => {
    if (!query.trim()) return setHits(null);
    let live = true;
    searchEmoji(query).then((h) => live && setHits(h)).catch(() => live && setHits([]));
    return () => { live = false; };
  }, [query]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.parentElement?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const pick = (e: string) => {
    const next = [e, ...recent.filter((r) => r !== e)].slice(0, 32);
    setRecent(next);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      /* private mode */
    }
    onPick(e);
  };

  // Picked as the mouse button goes down (focus stays in the search box): a click only counts when
  // press and release land on the same button, and the grid moving in between (results coming in,
  // the list scrolling to the focused button) dropped it, so it took two or three tries. Enter or
  // Space on a focused emoji still picks it (a click from the keyboard has no mouse press).
  const press = (choose: () => void) => ({
    onMouseDown: (e: React.MouseEvent) => { if (e.button === 0) { e.preventDefault(); choose(); } },
    onClick: (e: React.MouseEvent) => { if (e.detail === 0) choose(); },
  });

  const tone = useSkinTone();
  // In your skin tone, where an emoji has tones (recent ones are kept as picked).
  const list = (hits ?? (tab === -1 ? recent : tab === -2 ? [] : categories[tab]!.emojis.split(" "))).map((e) => (tab === -1 && hits === null ? e : toned(e, tone)));
  const customHits = hits !== null ? custom.filter((i) => i.shortcode.toLowerCase().includes(query.trim().toLowerCase())) : tab === -2 ? custom : [];
  return (
    <div className="menu emoji-picker" ref={ref} role="dialog" aria-label={t("composer.emoji")} style={style}>
      {/* No autocorrect or spell check on emoji names: macOS kept a correction pending there, and
          the first click outside the box went to settling it instead of to the emoji. */}
      <input className="emoji-search" autoFocus value={query} placeholder={t("emoji.search")} onChange={(e) => setQuery(e.target.value)}
        spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
        onKeyDown={(e) => { if (e.key === "Enter" && list[0] && hits?.[0]) { e.preventDefault(); pick(list[0]); } }} />
      <div className="emoji-skins" role="radiogroup" aria-label={t("emoji.skinTone")}>
        {SKIN_SWATCHES.map((swatch, i) => (
          <button key={swatch} role="radio" aria-checked={tone === i} className={`emoji-skin ${tone === i ? "on" : ""}`} title={t(`emoji.skin.${i}` as Key)}
            {...press(() => updateSettings({ skinTone: i }))}>{swatch}</button>
        ))}
      </div>
      {hits === null && <div className="emoji-tabs">
        {recent.length > 0 && <button className={`emoji-tab ${tab === -1 ? "on" : ""}`} title={t("emoji.recent")} onClick={() => setTab(-1)}>🕘</button>}
        {custom.length > 0 && onPickCustom && <button className={`emoji-tab ${tab === -2 ? "on" : ""}`} title={t("emoji.custom")} onClick={() => setTab(-2)}>★</button>}
        {categories.map((c, i) => (
          <button key={c.name} className={`emoji-tab ${tab === i ? "on" : ""}`} title={t(c.name)} onClick={() => setTab(i)}>{c.icon}</button>
        ))}
      </div>}
      <div className="emoji-grid">
        {list.map((e) => <button key={e} className="emoji" {...press(() => pick(e))}>{e}</button>)}
        {onPickCustom && account && customHits.map((img) => (
          <button key={img.shortcode + img.url} className="emoji custom" title={`:${img.shortcode}:`} {...press(() => onPickCustom(img))}>
            <img src={mediaUrl(account, img.url, 64)} alt={`:${img.shortcode}:`} />
          </button>
        ))}
        {hits?.length === 0 && customHits.length === 0 && <p className="empty">{t("emoji.noMatch")}</p>}
      </div>
    </div>
  );
}
