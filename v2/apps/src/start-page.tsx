// SevynOS v2 — Browser start page (macOS Safari Start Page look).
//
// Shown when the active tab is a blank/new tab (about:blank or
// chrome://newtab/) or when there are no tabs at all. Favorites and
// Suggestions navigate through the Browser's existing path
// (onNavigate → the WebView opens the URL); nothing here touches
// Chromium or the tab list directly.
//
// Layout (redesign, 2026-12-07): "Start Page" 22px heading + date
// line, then three categorical card sections — Favorites (a grid
// of 4 tiles per row), Suggestions (2 cards per row), Privacy
// Report (1 card). Every card is the surface bg with a 1px border
// and radius 12 (the painter has no stroke op, so the border is
// an outer View in the border colour around an inner View inset
// by 1px — see Card below). Section labels are 12px bold
// uppercase letterspaced, per the mockup.
//
// Privacy Report numbers are ILLUSTRATIVE display content — the
// tracker-prevention feature is a separate build decision, not part
// of this look. No tracker blocking or counting is built here.
//
// Favorite edits are session-only: removing a favorite lasts until
// the app relaunches. There is no favorites store yet — Edit is the
// look plus a basic remove, not persistence.

import * as React from "react";
import { View, Text, Image, Pressable, ScrollView } from "./host";
import { appIconPath } from "./icons";
import type { BrowserPalette } from "./browser-palette";
import { typeStyle } from "./theme";

type FavoriteTile =
  | { kind: "monogram"; label: string; bg: string }
  | { kind: "word"; label: string; bg: string }
  | { kind: "image"; src: string };

type Favorite = { name: string; url: string; tile: FavoriteTile };

const DEFAULT_FAVORITES: Favorite[] = [
  {
    name: "SevynOS",
    url: "https://github.com/realkevonporter/sevynos",
    tile: { kind: "monogram", label: "S", bg: "#5B5BD6" },
  },
  {
    name: "Tokrah",
    url: "https://tokrah.app",
    tile: { kind: "image", src: appIconPath("tokrah") },
  },
  {
    name: "Google",
    url: "https://www.google.com",
    tile: { kind: "monogram", label: "G", bg: "#4285F4" },
  },
  {
    name: "GitHub",
    url: "https://github.com",
    tile: { kind: "monogram", label: "G", bg: "#24292F" },
  },
  {
    name: "Lyft",
    url: "https://www.lyft.com",
    tile: { kind: "word", label: "lyft", bg: "#FF00BF" },
  },
];

type Suggestion = { title: string; subtitle: string; url: string; tint: string };

const SUGGESTIONS: Suggestion[] = [
  {
    title: "SevynOS — The Operating System",
    subtitle: "Learn about SevynOS features, downloads, and updates",
    url: "https://github.com/realkevonporter/sevynos",
    tint: "#5B5BD6",
  },
  {
    title: "Tokrah Console",
    subtitle: "Cloud platform dashboard and management tools",
    url: "https://tokrah.app",
    tint: "#0EA5E9",
  },
  {
    title: "Tradersyntax",
    subtitle: "Market analysis and trading resources",
    url: "https://tradersyntax.com",
    tint: "#22C55E",
  },
  {
    title: "Apple Developer",
    subtitle: "Docs, resources, and developer tools",
    url: "https://developer.apple.com",
    tint: "#6B7280",
  },
];

// A suggestion card's preview thumbnail: a skeleton of the page
// (window dots, a tinted hero block, a text line) — no live
// screenshot exists to show.
function Thumbnail(props: { colors: BrowserPalette; tint: string }): React.ReactElement {
  const dot = {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: props.colors.skeletonLine,
    marginRight: 4,
  };
  return (
    <View
      style={{
        height: 72,
        backgroundColor: props.colors.skeleton,
        borderRadius: 8,
        padding: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View style={dot} />
        <View style={dot} />
        <View style={dot} />
        <View
          style={{
            flex: 1,
            height: 6,
            borderRadius: 3,
            backgroundColor: props.colors.skeletonLine,
            marginLeft: 8,
          }}
        />
      </View>
      <View
        style={{
          height: 20,
          borderRadius: 4,
          backgroundColor: props.tint,
          marginTop: 10,
        }}
      />
      <View
        style={{
          height: 6,
          borderRadius: 3,
          backgroundColor: props.colors.skeletonLine,
          marginTop: 8,
        }}
      />
    </View>
  );
}

// A categorical card: the surface bg with a 1px border and radius
// 12. The border is the outer View in the border colour around an
// inner View inset by 1px (the host painter has no stroke op).
function Card(props: {
  colors: BrowserPalette;
  padding: number;
  style?: Record<string, unknown>;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <View
      style={{
        backgroundColor: props.colors.border,
        borderRadius: 13,
        ...(props.style ?? {}),
      }}
    >
      <View
        style={{
          margin: 1,
          backgroundColor: props.colors.card,
          borderRadius: 12,
          padding: props.padding,
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

// The date line under the heading ("Monday, December 7").
// Built from name tables, not toLocaleDateString: Hermes' Intl
// is not reliable enough for the options form.
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function dateLine(now: Date): string {
  return WEEKDAYS[now.getDay()] + ", " + MONTHS[now.getMonth()] + " " + now.getDate();
}

function domainOf(url: string): string {
  return url
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0];
}

export function StartPage(props: {
  colors: BrowserPalette;
  onNavigate: (url: string) => void;
}): React.ReactElement {
  const colors = props.colors;
  const [favorites, setFavorites] = React.useState<Favorite[]>(DEFAULT_FAVORITES);
  const [editing, setEditing] = React.useState(false);

  // A section label: 12px bold uppercase letterspaced, per the
  // mockup (the renderer has no textTransform, so the label is
  // written uppercase).
  function sectionLabel(label: string): React.ReactElement {
    return (
      <Text
        style={{
          ...typeStyle("callout"),
          fontWeight: "bold",
          letterSpacing: 1,
          color: colors.textSecondary,
          marginTop: 20,
          marginBottom: 8,
        }}
      >
        {label}
      </Text>
    );
  }

  function suggestionCard(s: Suggestion, i: number): React.ReactElement {
    return (
      <Card
        key={s.title}
        colors={colors}
        padding={12}
        style={{
          flex: 1,
          marginRight: i === 0 ? 8 : 0,
          marginLeft: i === 0 ? 0 : 8,
        }}
      >
        <Pressable onPress={() => props.onNavigate(s.url)}>
          <Thumbnail colors={colors} tint={s.tint} />
          <Text
            style={{
              ...typeStyle("headline"),
              color: colors.textPrimary,
              textAlign: "center",
              marginTop: 10,
            }}
          >
            {s.title}
          </Text>
          <Text
            style={{
              ...typeStyle("body"),
              color: colors.textSecondary,
              textAlign: "center",
              marginTop: 4,
            }}
          >
            {s.subtitle}
          </Text>
        </Pressable>
      </Card>
    );
  }

  function suggestionRow(pair: Suggestion[]): React.ReactElement {
    return (
      <View style={{ flexDirection: "row", marginTop: 16 }}>
        {pair.map((s, i) => suggestionCard(s, i))}
      </View>
    );
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.page }}>
      <View style={{ margin: 16 }}>
        <Text
          style={{
            ...typeStyle("title1"),
            fontWeight: "bold",
            color: colors.textPrimary,
          }}
        >
          Start Page
        </Text>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            marginTop: 4,
          }}
        >
          {dateLine(new Date())}
        </Text>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            marginTop: 20,
            marginBottom: 8,
          }}
        >
          <Text
            style={{
              ...typeStyle("callout"),
              fontWeight: "bold",
              letterSpacing: 1,
              color: colors.textSecondary,
            }}
          >
            FAVORITES
          </Text>
          <View style={{ flex: 1 }} />
          <Pressable
            onPress={() => setEditing(!editing)}
            style={{
              height: 28,
              paddingLeft: 12,
              paddingRight: 12,
              borderRadius: 14,
              backgroundColor: colors.editBg,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text
              style={{
                ...typeStyle("body"),
                fontWeight: "bold",
                color: colors.accentText,
              }}
            >
              {editing ? "Done" : "Edit"}
            </Text>
          </Pressable>
        </View>
        <Card colors={colors} padding={16}>
          <View
            style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center" }}
          >
            {favorites.map((f) => (
              <Pressable
                key={f.name}
                onPress={() => {
                  if (!editing) props.onNavigate(f.url);
                }}
                style={{ width: "25%", alignItems: "center", marginBottom: 12 }}
              >
                <View>
                  {f.tile.kind === "image" ? (
                    <Image
                      source={f.tile.src}
                      style={{ width: 38, height: 38, borderRadius: 9 }}
                    />
                  ) : (
                    <View
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 9,
                        backgroundColor: f.tile.bg,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                    >
                      <Text
                        style={{
                          ...(f.tile.kind === "word"
                            ? typeStyle("body")
                            : typeStyle("title1")),
                          fontWeight: "bold",
                          color: "#ffffff",
                          textAlign: "center",
                        }}
                      >
                        {f.tile.label}
                      </Text>
                    </View>
                  )}
                  {editing ? (
                    <Pressable
                      onPress={() =>
                        setFavorites(favorites.filter((g) => g.name !== f.name))
                      }
                      style={{
                        position: "absolute",
                        top: -6,
                        right: -6,
                        width: 20,
                        height: 20,
                        borderRadius: 10,
                        backgroundColor: colors.danger,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                    >
                      <Text
                        style={{
                          ...typeStyle("body"),
                          fontWeight: "bold",
                          color: "#ffffff",
                          textAlign: "center",
                        }}
                      >
                        ×
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
                <Text
                  style={{
                    ...typeStyle("body"),
                    color: colors.textSecondary,
                    marginTop: 6,
                    textAlign: "center",
                  }}
                >
                  {f.name}
                </Text>
                <Text
                  style={{
                    ...typeStyle("subhead"),
                    color: colors.textMuted,
                    textAlign: "center",
                  }}
                >
                  {domainOf(f.url)}
                </Text>
              </Pressable>
            ))}
          </View>
        </Card>
        {sectionLabel("SUGGESTIONS")}
        {suggestionRow(SUGGESTIONS.slice(0, 2))}
        {suggestionRow(SUGGESTIONS.slice(2))}
        {sectionLabel("PRIVACY REPORT")}
        <Card colors={colors} padding={16}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
            <View style={{ flexDirection: "row", alignItems: "center", marginRight: 24 }}>
              <View
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 20,
                  backgroundColor: colors.accentText,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <Text
                  style={{
                    ...typeStyle("title2"),
                    fontWeight: "bold",
                    color: "#ffffff",
                    textAlign: "center",
                  }}
                >
                  ✓
                </Text>
              </View>
              <Text
                style={{
                  ...typeStyle("title2"),
                  fontWeight: "bold",
                  color: colors.textPrimary,
                  marginLeft: 12,
                }}
              >
                Privacy Report
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", marginRight: 24 }}>
              <View
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: 6,
                  backgroundColor: colors.accentText,
                  justifyContent: "center",
                  alignItems: "center",
                  marginRight: 8,
                }}
              >
                <Text
                  style={{
                    ...typeStyle("subhead"),
                    fontWeight: "bold",
                    color: "#ffffff",
                    textAlign: "center",
                  }}
                >
                  ✓
                </Text>
              </View>
              <View>
                <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
                  Trackers prevented
                </Text>
                <Text
                  style={{
                    ...typeStyle("title1"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  93
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-end",
                  marginRight: 8,
                }}
              >
                <View
                  style={{
                    width: 4,
                    height: 8,
                    backgroundColor: colors.accentText,
                    borderRadius: 2,
                    marginRight: 2,
                  }}
                />
                <View
                  style={{
                    width: 4,
                    height: 14,
                    backgroundColor: colors.accentText,
                    borderRadius: 2,
                    marginRight: 2,
                  }}
                />
                <View
                  style={{
                    width: 4,
                    height: 20,
                    backgroundColor: colors.accentText,
                    borderRadius: 2,
                  }}
                />
              </View>
              <View>
                <Text style={{ ...typeStyle("callout"), color: colors.textSecondary }}>
                  Websites that contacted
                </Text>
                <Text
                  style={{
                    ...typeStyle("title1"),
                    fontWeight: "bold",
                    color: colors.textPrimary,
                  }}
                >
                  54%
                </Text>
              </View>
            </View>
          </View>
        </Card>
        <Text
          style={{
            ...typeStyle("body"),
            color: colors.textSecondary,
            textAlign: "center",
            marginTop: 12,
          }}
        >
          Privacy protections are active • Updated just now
        </Text>
      </View>
    </ScrollView>
  );
}
