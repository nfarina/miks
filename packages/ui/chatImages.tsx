import { colors } from "crosswing/colors";
import { fonts } from "crosswing/fonts";
import { ImageViewer } from "crosswing/components/ImageViewer";
import { HotKeyContextDataAttributes } from "crosswing/hooks/useHotKey";
import { useModal } from "crosswing/modals/context";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { css, keyframes, styled } from "styled-components";
import { daemon, type ImageResult } from "./daemon";

/**
 * Images in a chat message (`renderMarkdown` leaves each as `data-src`):
 * a path, as the agent wrote it, from the tab's Mac, at once; one from the
 * web only once you click it, since loading it tells its server whatever
 * its address says, and an agent can be talked into writing anything there.
 */
export function showChatImages(content: HTMLElement, tabId: string) {
  for (const image of content.querySelectorAll<HTMLImageElement>("img[data-src]")) {
    const source = image.dataset.src!;
    delete image.dataset.src;
    image.hidden = true;
    if (/^https?:\/\//i.test(source)) waitForClick(image, source);
    else void showLocal(image, source, tabId);
  }
}

/** Images as last shown, by tab and source, so a message rendered again (the panel reopening) doesn't flash. */
const shown = new Map<string, { src: string; mtime?: number }>();

async function showLocal(image: HTMLImageElement, source: string, tabId: string) {
  const key = `${tabId}\n${source}`;
  const before = shown.get(key);
  if (before) show(image, before.src);
  if (!daemon.speaks(10)) return missing(image, source);

  // Relative to the tab's folder, where the agent started; `~` its home.
  const [found] = await daemon.findPaths(tabId, [decodePath(source)]);
  if (!found || found.folder) return missing(image, source);
  const result = await daemon.readImage(found.path, before?.mtime);
  if (result.unchanged && before) return;
  const src = dataURL(result);
  if (!src) return missing(image, source);
  shown.set(key, { src, mtime: result.mtime });
  show(image, src);
}

/** A stand-in that says where it's from, and shows it when clicked (fetched by the tab's Mac). */
function waitForClick(image: HTMLImageElement, url: string) {
  const host = url.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
  const button = document.createElement("button");
  button.type = "button";
  button.className = "image-standin";
  button.textContent = image.alt ? `${image.alt} (image from ${host})` : `Image from ${host}`;
  button.title = `Show ${url}`;
  button.addEventListener("click", async () => {
    button.disabled = true;
    const src = daemon.speaks(10) ? dataURL(await daemon.fetchImage(url)) : null;
    if (src) {
      button.remove();
      show(image, src);
    } else {
      button.disabled = false;
      button.title = `Couldn't show ${url}`;
      button.classList.add("failed");
    }
  });
  image.after(button);
}

function show(image: HTMLImageElement, src: string) {
  image.src = src;
  image.hidden = false;
  image.dataset.viewable = "";
}

/** Its alt text, rather than the browser's broken image. */
function missing(image: HTMLImageElement, source: string) {
  if (!image.isConnected || !image.hidden) return;
  const span = document.createElement("span");
  span.className = "image-standin failed";
  span.textContent = image.alt || source.split("/").pop()!;
  span.title = `Couldn't show ${source}`;
  image.replaceWith(span);
}

const dataURL = (result: ImageResult) => (result.data ? `data:${result.mime};base64,${result.data}` : null);

/** `my%20scan.png` as the file's name; a path that isn't escaped as it was. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Click handling for a message's images: a click on one shows it over the
 * whole window. Whether it was one.
 */
export function useImageViewer() {
  const modal = useModal((src: string, alt: string) => <ImageOverlay src={src} alt={alt} onClose={() => modal.hide()} />);

  return function onClick(event: MouseEvent): boolean {
    const image = (event.target as HTMLElement).closest<HTMLImageElement>("img[data-viewable]");
    if (!image) return false;
    event.preventDefault();
    modal.show(image.src, image.alt);
    return true;
  };
}

function ImageOverlay({
  src,
  alt,
  onClose,
  in: animatingIn,
  onExited,
}: {
  src: string;
  alt: string;
  onClose: () => void;
  // Provided by the modal's TransitionGroup.
  in?: boolean;
  onExited?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const touch = matchMedia("(pointer: coarse)").matches;

  // The keyboard here, or Escape goes to whatever had it (a terminal's shell).
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);

  return (
    <StyledImageOverlay
      ref={ref}
      tabIndex={-1}
      data-animating-in={animatingIn}
      onAnimationEnd={() => animatingIn === false && onExited?.()}
      onClick={() => !touch && onClose()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
      {...HotKeyContextDataAttributes}
    >
      {touch ? (
        <>
          {/* Pinch to zoom, once its size is known. */}
          {size ? (
            <ImageViewer className="viewer" contentSize={size}>
              <img src={src} alt={alt} />
            </ImageViewer>
          ) : (
            <img
              className="measure"
              src={src}
              alt={alt}
              onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
            />
          )}
          <button className="close" onClick={onClose}>
            Done
          </button>
        </>
      ) : (
        <img className="fit" src={src} alt={alt} />
      )}
    </StyledImageOverlay>
  );
}

const fadeIn = keyframes`
  from { opacity: 0; }
  to { opacity: 1; }
`;

const fadeOut = keyframes`
  from { opacity: 1; }
  to { opacity: 0; }
`;

const StyledImageOverlay = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.85);
  outline: none;
  cursor: zoom-out;
  animation: ${fadeIn} 0.15s ease-out both;

  &[data-animating-in="false"] {
    animation: ${fadeOut} 0.15s ease-in both;
  }

  > img.fit {
    max-width: calc(100% - 64px);
    max-height: calc(100% - 64px);
    object-fit: contain;
    border-radius: 4px;
  }

  > img.measure {
    visibility: hidden;
  }

  > .viewer {
    position: absolute;
    inset: 0;
  }

  > .close {
    position: absolute;
    top: calc(var(--safe-area-top, 0px) + 12px);
    right: calc(var(--safe-area-right, 0px) + 12px);
    padding: 6px 14px;
    border: none;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.2);
    color: white;
    font: ${fonts.displayMedium({ size: 15, line: "20px" })};
  }
`;

/** How a message's images and their stand-ins look, in its own styles. */
export const chatImagesCSS = () => css`
  img {
    display: block;
    max-width: min(100%, 480px);
    max-height: 240px;
    margin: 4px 0;
    border-radius: 6px;
    object-fit: contain;
  }

  /* Waiting to be read, or for a click: the display above would show it, broken. */
  img[hidden] {
    display: none;
  }

  img[data-viewable] {
    cursor: zoom-in;
  }

  .image-standin {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 4px;
    border: 1px dashed ${colors.separator()};
    background: none;
    color: ${colors.textSecondary()};
    font: ${fonts.display({ size: 12, line: "18px" })};
  }

  button.image-standin {
    cursor: pointer;

    &:hover {
      color: ${colors.text()};
      border-color: ${colors.textSecondary()};
    }
  }

  .image-standin.failed {
    opacity: 0.7;
  }
`;
