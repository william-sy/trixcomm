import { useJoining } from "./joining";
import { t } from "./i18n";

/** An invite's Accept button: "Joining…" and disabled while the join is on its way. */
export function AcceptButton({ id, className, onAccept }: { id: string; className: string; onAccept: (id: string) => void }) {
  const joining = useJoining(id);
  return (
    <button className={className} disabled={joining} onClick={(e) => { e.stopPropagation(); onAccept(id); }}>
      {joining ? t("chat.joining") : t("common.accept")}
    </button>
  );
}
