import { type RefObject, useEffect } from "react";

/** Closes on Escape or a pointer press outside every given element. */
export function useDismiss(
  ref: RefObject<HTMLElement | null> | readonly RefObject<HTMLElement | null>[],
  open: boolean,
  onClose: () => void,
) {
  useEffect(() => {
    if (!open) {
      return;
    }
    function handlePointer(event: PointerEvent) {
      const refs = Array.isArray(ref) ? ref : [ref];
      if (!refs.some((r) => r.current?.contains(event.target as Node))) {
        onClose();
      }
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }
    document.addEventListener("pointerdown", handlePointer);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("pointerdown", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [ref, open, onClose]);
}
