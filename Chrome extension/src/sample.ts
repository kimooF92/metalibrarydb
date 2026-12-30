export const labels = ["Winners", "Scaling", "Testing"] as const;
export const formats = ["Video", "Image"] as const;
export type Label = typeof labels[number];
export type Format = typeof formats[number];
export type Limits = { winner: number; scaling: number; copies: number };
export const defaults: Limits = { winner: 25, scaling: 10, copies: 2 };

const destinations = [
  "boudin-porte", "pack-rangement", "panier-tresse",
  "support-bois", "lampe-de-table", "housse-coussin",
];
const captions = [
  "Un bas de porte pour les jours de vent",
  "رتّب مطبخك مع طقم التخزين",
  "Panier tressé à la main",
  "Support mural en bois naturel",
  "Une lumière douce pour le salon",
  "ألوان جديدة لوسائد الصالون",
];

// [running days, observed copies, product index] — null represents Messenger.
function sample(format: Format, rows: [number, number, number | null][]) {
  return rows.map(([days, copies, index], i) => ({
    id: format + (i + 1), format, days, copies,
    path: index === null ? null : "/product/" + destinations[index],
    caption: index === null ? "راسلنا لاكتشاف المجموعة" : captions[index],
  }));
}

export const sampleAds = [
  ...sample("Video", [[47,1,0], [32,1,0], [7,2,2], [23,1,1], [17,1,1], [10,1,3], [8,1,0], [1,1,null]]),
  ...sample("Image", [[39,1,0], [31,1,2], [25,1,4], [4,3,3], [22,1,0], [14,1,1], [3,1,5]]),
];

export function classify(days: number, copies: number, rules: Limits): Label {
  if (days >= rules.winner || copies >= rules.copies) return "Winners";
  return days >= rules.scaling ? "Scaling" : "Testing";
}

export type Ad = typeof sampleAds[number] & { status: Label };
export type Filter = Partial<Pick<Ad, "status" | "format" | "path">>;

export function matching(ads: Ad[], filter: Filter) {
  return ads.filter(ad =>
    (!filter.status || ad.status === filter.status) &&
    (!filter.format || ad.format === filter.format) &&
    (filter.path === undefined || ad.path === filter.path)
  );
}
