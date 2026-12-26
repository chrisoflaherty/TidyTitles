/**
 * Fill in album details a matched track lacks from the file's own tags, so
 * the `{album_artist}`, `{genre}`, `{track_total}`, `{disc_total}`, and
 * `{disc_multi}` placeholders have a value when the tags carry one.
 *
 * Provider values always win; tags only fill gaps.
 */

import { createAlbum, createArtist } from "./models";
import type { Album, ParsedMusicInfo, Track } from "./models";

/** MusicBrainz supplies this placeholder when a release has no artist credit. */
export function albumArtistName(album?: Album): string | undefined {
  const artist = album?.artist;
  if (!artist?.name || (!artist.id && artist.name === "Unknown Artist")) return undefined;
  return artist.name;
}

export function withTagDetails(track: Track, tags: ParsedMusicInfo): Track {
  let out = track;

  if (out.genres.length === 0 && tags.genre) {
    out = { ...out, genres: [tags.genre] };
  }

  let album = out.album;
  if (!album) {
    if (!tags.album && !tags.albumArtist && !tags.totalTracks && !tags.totalDiscs) return out;
    album = createAlbum({
      id: "local",
      provider: "local",
      title: tags.album ?? "",
      year: tags.year,
      artist: createArtist({ id: "local", name: tags.albumArtist ?? "", provider: "local" }),
    });
  }

  // Local albums may initially carry the track artist (e.g. a compilation).
  const artist = albumArtistName(album);
  if (tags.albumArtist && (album.provider === "local" || !artist) && tags.albumArtist !== artist) {
    album = { ...album, artist: createArtist({ id: "local", name: tags.albumArtist, provider: "local" }) };
  }
  if (album.totalTracks == null && tags.totalTracks) album = { ...album, totalTracks: tags.totalTracks };
  if (album.totalDiscs == null && tags.totalDiscs) album = { ...album, totalDiscs: tags.totalDiscs };
  return album === out.album ? out : { ...out, album };
}
