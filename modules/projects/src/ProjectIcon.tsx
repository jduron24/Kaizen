import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FolderGit2, Upload } from 'lucide-react';
import { errorMessage, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Button, Input, Spinner, useQuery } from '@kaizen/ui';
import type { IconChoice, Project } from './server';
import { projectsApi as api } from './api';

/** Last known icons, so they don't flash while a page loads. */
const cache = new Map<string, string | null>();

// Icons are mostly drawn for light backgrounds, so see-through ones get a light tile.
const tile = 'shrink-0 rounded-md bg-white/90 object-contain';

/** A project's icon, or a folder if it has none. */
export function ProjectIcon({ id, className = 'h-5 w-5' }: { id: string; className?: string }) {
  const q = useQuery(async () => {
    const icon = await api.icon({ id });
    cache.set(id, icon);
    return icon;
  }, [id]);
  useKaizenEvents((e) => {
    if (e.type === 'project.updated' && (e.payload as { id: string }).id === id) q.reload();
  });
  const [broken, setBroken] = useState<string | null>(null);
  const src = q.data === undefined ? cache.get(id) : q.data;
  if (!src || src === broken) return <FolderGit2 className={`shrink-0 text-muted ${className}`} />;
  return <img src={src} alt="" draggable={false} onError={() => setBroken(src)} className={`${tile} ${className}`} />;
}

/** Shrinks a picture to a small PNG to keep in Kaizen. */
async function toIcon(file: File): Promise<string> {
  const url = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(new Error("Couldn't read that file"));
    r.readAsDataURL(file);
  });
  const img = new Image();
  img.src = url;
  await img.decode().catch(() => {
    throw new Error("Kaizen can't show that image. Try a PNG, SVG or JPEG.");
  });
  const SIZE = 128;
  const w = img.naturalWidth || SIZE;
  const h = img.naturalHeight || SIZE;
  const scale = SIZE / Math.max(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  canvas.getContext('2d')!.drawImage(img, (SIZE - w * scale) / 2, (SIZE - h * scale) / 2, w * scale, h * scale);
  return canvas.toDataURL('image/png');
}

function Choice({ label, title, selected, onClick, children }: { label: string; title?: string; selected: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button
      title={title ?? label}
      aria-pressed={selected}
      onClick={onClick}
      className={`flex min-w-0 flex-col items-center gap-1.5 rounded-lg border p-2 hover:bg-raised ${selected ? 'border-accent bg-raised' : 'border-transparent'}`}
    >
      {children}
      <span className="w-full truncate text-center text-[11px] text-muted">{label}</span>
    </button>
  );
}

/** Reads its image only once it scrolls into view. */
function Thumb({ id, path }: { id: string; path: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      api.image({ id, path }).then(
        (s) => alive && setSrc(s),
        (err: unknown) => alive && setFailed(errorMessage(err)),
      );
    });
    seen.observe(ref.current!);
    return () => {
      alive = false;
      seen.disconnect();
    };
  }, [id, path]);
  return (
    <span ref={ref} title={failed ?? undefined} className="flex h-10 w-10 items-center justify-center">
      {src && !failed ? <img src={src} alt="" onError={() => setFailed("Can't show this image")} className={`${tile} h-10 w-10`} /> : <span className="text-xs text-muted">{failed ? '?' : ''}</span>}
    </span>
  );
}

function IconPicker({ project, onClose }: { project: Project; onClose(): void }) {
  const { toast } = useShell();
  const dialog = useRef<HTMLDialogElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState('');
  const found = useQuery(() => api.images({ id: project.id }), [project.id]);
  useEffect(() => {
    const d = dialog.current!;
    if (!d.open) d.showModal();
  }, []);

  async function choose(icon: IconChoice, upload?: string) {
    try {
      await api.setIcon({ id: project.id, icon, upload });
      dialog.current?.close();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function upload(f: File | undefined) {
    if (!f) return;
    try {
      await choose({ kind: 'upload' }, await toIcon(f));
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  const { icon } = project;
  const words = filter.toLowerCase();
  const images = found.data?.images.filter((p) => p.toLowerCase().includes(words)) ?? [];
  return (
    <dialog
      ref={dialog}
      aria-label="Project icon"
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
      className="m-auto w-[min(640px,92vw)] rounded-xl border border-border bg-panel p-0 text-fg shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex max-h-[70vh] flex-col gap-4 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium">Icon for {project.name}</h2>
          <Button size="sm" icon={Upload} onClick={() => file.current?.click()}>
            Upload image…
          </Button>
          <input
            ref={file}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void upload(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
        <div className="grid grid-cols-6 gap-2">
          <Choice label="Automatic" title={found.data?.best ? `The web app's icon: ${found.data.best}` : 'No web app icon found, so a folder is shown'} selected={icon.kind === 'auto'} onClick={() => void choose({ kind: 'auto' })}>
            {found.data?.best ? <Thumb id={project.id} path={found.data.best} /> : <FolderGit2 className="h-10 w-10 p-1.5 text-muted" />}
          </Choice>
          <Choice label="Folder" selected={icon.kind === 'none'} onClick={() => void choose({ kind: 'none' })}>
            <FolderGit2 className="h-10 w-10 p-1.5 text-muted" />
          </Choice>
        </div>
        <Input className="shrink-0" aria-label="Filter images" placeholder="Filter images in this project…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="min-h-24 overflow-y-auto">
          {found.error ? (
            <p className="text-sm text-red-400">{found.error}</p>
          ) : !found.data ? (
            <Spinner />
          ) : images.length === 0 ? (
            <p className="text-sm text-muted">{filter ? 'No images match.' : 'No images in this project. Upload one instead.'}</p>
          ) : (
            <div className="grid grid-cols-6 gap-2">
              {images.map((path) => (
                <Choice key={path} label={path.split('/').pop()!} title={path} selected={icon.kind === 'file' && icon.path === path} onClick={() => void choose({ kind: 'file', path })}>
                  <Thumb id={project.id} path={path} />
                </Choice>
              ))}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}

/** The icon on the project page. Click to change it. */
export function EditableProjectIcon({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button title="Change icon" aria-label="Change project icon" onClick={() => setOpen(true)} className="shrink-0 rounded-lg p-1 hover:bg-raised">
        <ProjectIcon id={project.id} className="h-10 w-10" />
      </button>
      {open && <IconPicker project={project} onClose={() => setOpen(false)} />}
    </>
  );
}
