import { useCallback, useEffect, useRef, useState } from 'react';
import { PHOTO_LIMIT_BYTES, PHOTO_LIMIT_MESSAGE } from './lib/images/photo-limit';

type Restaurant = { slug: string; name: string };
type Job = { id: string; dish: string; status: string; paise: number; paidAt: number | null };
type Board = {
  requests: string[];
  paid: boolean;
  seconds: number;
  totalPaise: number;
  dishes: { id: string; name: string; image: string }[];
  jobs: Job[];
};
type Asset = {
  dishName: string;
  publicUrl: string;
  licenseType: string;
  approvalStatus: string;
  visibility: string;
};
const root = '/api/owner/photos';
const button = 'rounded-lg bg-emerald-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50';
const field = 'min-w-0 rounded-lg border border-slate-700 bg-slate-950 p-2 text-sm';
const card = 'space-y-3 rounded-xl border border-slate-800 bg-slate-900 p-4';
async function api<T>(url: string, body?: File | Record<string, string>): Promise<T> {
  const response = await fetch(
    url,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': body instanceof File ? body.type : 'application/json' },
          body: body instanceof File ? body : JSON.stringify(body),
        }
      : { cache: 'no-store' },
  );
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Please retry.');
  return result;
}

export function RestaurantPhotos() {
  const [list, setList] = useState<Restaurant[]>([]);
  const [slug, setSlug] = useState('');
  const [message, setMessage] = useState('Checking restaurant access…');
  useEffect(() => {
    void api<{ restaurants: Restaurant[] }>(root)
      .then(({ restaurants }) => {
        setList(restaurants);
        setSlug(restaurants[0]?.slug || '');
        setMessage(
          restaurants.length ? '' : 'No restaurant linked. Use the same Google account as in the Owner app.',
        );
      })
      .catch((e) => setMessage(e.message));
  }, []);
  return (
    <section className="mx-auto max-w-4xl space-y-4 text-slate-100">
      <h2 className="text-xl font-semibold">Restaurant photos</h2>
      {message || (
        <label>
          Restaurant{' '}
          <select className={field} value={slug} onChange={(e) => setSlug(e.target.value)}>
            {list.map((r) => (
              <option key={r.slug} value={r.slug}>
                {r.name || r.slug}
              </option>
            ))}
          </select>
        </label>
      )}
      {slug && <BoardView key={slug} slug={slug} />}
    </section>
  );
}

function BoardView({ slug }: { slug: string }) {
  const endpoint = root + '/' + slug;
  const [board, setBoard] = useState<Board>();
  const [dish, setDish] = useState('');
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [search, setSearch] = useState('');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [selected, setSelected] = useState<{ file: File; id: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++version.current;
    const b = await api<Board>(endpoint);
    if (current === version.current) setBoard(b);
  }, [endpoint]);
  const pending = board?.jobs.filter((j) => !['Failed', 'Completed'].includes(j.status)).length || 0;
  useEffect(() => {
    const update = () => {
      if (!document.hidden) void refresh().catch((e) => setNotice(e.message));
    };
    update();
    window.addEventListener('focus', update);
    return () => window.removeEventListener('focus', update);
  }, [refresh]);
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refresh().catch((e) => setNotice(e.message));
    }, 5000);
    return () => clearInterval(timer);
  }, [pending, refresh]);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void api<{ assets: Asset[] }>(
        '/api/images/catalog?status=approved&view=menu&search=' + encodeURIComponent(search.trim()),
      )
        .then((r) => {
          if (live)
            setAssets(
              r.assets.filter(
                (a) =>
                  a.approvalStatus === 'approved' &&
                  a.visibility === 'public' &&
                  ['CC0', 'CC0-1.0'].includes(a.licenseType),
              ),
            );
        })
        .catch((e) => {
          if (live) setNotice(e.message);
        });
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search]);
  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setNotice('');
    try {
      await action();
      setNotice(success);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Please retry.');
    } finally {
      setBusy(false);
      void refresh().catch((e) => setNotice(e.message));
    }
  }
  function assign(data: Record<string, string>) {
    void run(async () => {
      await api(endpoint + '/assign', data);
    }, 'QR menu updated.');
  }
  return (
    <>
      <div role="status" className="text-sm text-amber-200">
        {notice}
      </div>
      {!board ? (
        <button className={button} onClick={() => void run(refresh, '')}>
          Refresh
        </button>
      ) : (
        <>
          <form
            className={card}
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await api(endpoint + '/requests', { name });
                setName('');
              }, 'Dish name submitted.');
            }}
          >
            <h3>Request a dish photo</h3>
            <div className="flex flex-wrap gap-2">
              <input
                className={field}
                placeholder="Dish name"
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <button className={button} disabled={busy || !name.trim()}>
                Submit name
              </button>
            </div>
            {board.requests.length > 0 && (
              <p className="text-sm text-slate-300">Recent requests · {board.requests.join(', ')}</p>
            )}
          </form>
          <label className="flex flex-wrap items-center gap-2">
            Menu item
            <select
              disabled={busy}
              className={field}
              value={dish}
              onChange={(e) => {
                setDish(e.target.value);
                setSelected([]);
              }}
            >
              <option value="">Select a dish</option>
              {board.dishes.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          {board.paid && (
            <div className={card}>
              <h3>Private restaurant photos</h3>
              <p className="text-sm">
                ₹1 per successful photo, including AI enhancement, square crop, resizing and compression. A
                new upload costs ₹1 again. Only photos you assign appear on your menu.
              </p>
              <input
                aria-label="Choose photos"
                className="w-full text-sm"
                disabled={busy || !dish}
                multiple
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  e.target.value = '';
                  const invalid = files.some((f) => f.size > PHOTO_LIMIT_BYTES);
                  setSelected(invalid ? [] : files.map((file) => ({ file, id: crypto.randomUUID() })));
                  setNotice(invalid ? PHOTO_LIMIT_MESSAGE : '');
                }}
              />
              <p>
                {selected.length} selected · ₹{selected.length} if all succeed · Estimated{' '}
                {(selected.length + pending) * board.seconds}s
              </p>
              <button
                className={button}
                disabled={busy || !selected.length || !dish}
                onClick={() =>
                  void run(async () => {
                    for (const item of selected)
                      await api(
                        endpoint + '/jobs/' + item.id + '?dish=' + encodeURIComponent(dish),
                        item.file,
                      );
                    setSelected([]);
                  }, 'Photos queued.')
                }
              >
                {busy ? 'Working…' : 'Process selected photos'}
              </button>
            </div>
          )}
          <div className={card}>
            <h3>Processing history · ₹{board.totalPaise / 100} billed</h3>
            {board.jobs.some((j) => j.status === 'Completed' && !j.paidAt) && (
              <>
                <input
                  aria-label="Mobile number for Cashfree"
                  placeholder="Mobile number for Cashfree"
                  inputMode="tel"
                  className={field}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, '').slice(0, 10))}
                />
                <p>After payment, return here and choose Verify.</p>
              </>
            )}
            {board.jobs.map((job) => (
              <div key={job.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  {board.dishes.find((d) => d.id === job.dish)?.name || job.dish} · {job.id.slice(0, 8)} ·{' '}
                  {job.status} · ₹{job.paise / 100}
                </span>
                {job.status === 'Completed' && !job.paidAt && (
                  <div className="flex gap-2">
                    <button
                      className={button}
                      disabled={busy || !/^([6-9][0-9]{9})$/.test(phone)}
                      onClick={() =>
                        void run(async () => {
                          const result = await api<{ paid: boolean; checkoutUrl?: string }>(
                            endpoint + '/checkout',
                            { jobId: job.id, phone },
                          );
                          if (result.checkoutUrl) window.location.assign(result.checkoutUrl);
                        }, 'Checkout updated.')
                      }
                    >
                      Pay ₹1
                    </button>
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const result = await api<{ paid: boolean }>(endpoint + '/verify', {
                            jobId: job.id,
                          });
                          if (!result.paid) throw new Error('Payment pending.');
                        }, 'Payment verified.')
                      }
                    >
                      Verify
                    </button>
                  </div>
                )}
                {job.status === 'Completed' && !!job.paidAt && (
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => assign({ dishId: job.dish, jobId: job.id })}
                  >
                    {board.dishes.find((d) => d.id === job.dish)?.image.endsWith('/' + job.id + '.webp')
                      ? 'On menu'
                      : 'Use on menu'}
                  </button>
                )}
                {job.status === 'Failed' && board.paid && (
                  <label>
                    Retry same photo
                    <input
                      type="file"
                      disabled={busy}
                      className="block max-w-56"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file && file.size > PHOTO_LIMIT_BYTES) setNotice(PHOTO_LIMIT_MESSAGE);
                        else if (file)
                          void run(async () => {
                            await api(
                              endpoint + '/jobs/' + job.id + '?dish=' + encodeURIComponent(job.dish),
                              file,
                            );
                          }, 'Retry queued.');
                      }}
                    />
                  </label>
                )}
              </div>
            ))}
          </div>
          <div className={card}>
            <h3>Free catalog · approved CC0 photos</h3>
            <input
              placeholder="Search dishes"
              className={field}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {assets.map((a) => (
                <div className="space-y-2" key={a.publicUrl}>
                  <img
                    className="aspect-square w-full rounded-lg object-cover"
                    loading="lazy"
                    src={a.publicUrl}
                    alt={a.dishName}
                  />
                  <p>{a.dishName}</p>
                  <button
                    className={button}
                    disabled={busy || !dish}
                    onClick={() =>
                      assign({ dishId: dish, url: new URL(a.publicUrl, 'https://food-img.acropin.com').href })
                    }
                  >
                    Use on menu
                  </button>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </>
  );
}
