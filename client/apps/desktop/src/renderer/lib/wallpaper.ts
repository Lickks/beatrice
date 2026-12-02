// Modified by the Beatrice project.
import type { WallpaperId } from '@/../shared/appearanceSettings';
import cindyWindow from '@/assets/wallpapers/cindy-window.webp';
import cindyStudio from '@/assets/wallpapers/cindy-studio.webp';
import cindyDream from '@/assets/wallpapers/cindy-dream.webp';
import cindyWindowVideo from '@/assets/wallpapers/cindy-window.mp4';
import cindyStudioVideo from '@/assets/wallpapers/cindy-studio.mp4';
import cindyDreamVideo from '@/assets/wallpapers/cindy-dream.mp4';
import wheatfieldWatch from '@/assets/wallpapers/wheatfield-watch.webp';
import teacupCat from '@/assets/wallpapers/teacup-cat.webp';
import moonSolitude from '@/assets/wallpapers/moon-solitude.webp';
import nightLaunch from '@/assets/wallpapers/night-launch.webp';
import stardustVortex from '@/assets/wallpapers/stardust-vortex.webp';
import silentOrbits from '@/assets/wallpapers/silent-orbits.webp';
import duneDawn from '@/assets/wallpapers/dune-dawn.webp';
import planetDawn from '@/assets/wallpapers/planet-dawn.webp';
import neonValley from '@/assets/wallpapers/neon-valley.webp';
import silentCircuit from '@/assets/wallpapers/silent-circuit.webp';
import indigoFolds from '@/assets/wallpapers/indigo-folds.webp';
import cloudRoaming from '@/assets/wallpapers/cloud-roaming.webp';
import duneSphere from '@/assets/wallpapers/dune-sphere.webp';
import oceanClouds from '@/assets/wallpapers/ocean-clouds.webp';
import blushLeaves from '@/assets/wallpapers/blush-leaves.webp';
import whiteWilderness from '@/assets/wallpapers/white-wilderness.webp';
import roseQuartz from '@/assets/wallpapers/rose-quartz.webp';
import silverVeins from '@/assets/wallpapers/silver-veins.webp';
import dawnArc from '@/assets/wallpapers/dawn-arc.webp';
import tidalLines from '@/assets/wallpapers/tidal-lines.webp';
import wheatfieldWatchThumbnail from '@/assets/wallpapers/thumbnails/wheatfield-watch.webp';
import teacupCatThumbnail from '@/assets/wallpapers/thumbnails/teacup-cat.webp';
import moonSolitudeThumbnail from '@/assets/wallpapers/thumbnails/moon-solitude.webp';
import nightLaunchThumbnail from '@/assets/wallpapers/thumbnails/night-launch.webp';
import stardustVortexThumbnail from '@/assets/wallpapers/thumbnails/stardust-vortex.webp';
import silentOrbitsThumbnail from '@/assets/wallpapers/thumbnails/silent-orbits.webp';
import duneDawnThumbnail from '@/assets/wallpapers/thumbnails/dune-dawn.webp';
import planetDawnThumbnail from '@/assets/wallpapers/thumbnails/planet-dawn.webp';
import neonValleyThumbnail from '@/assets/wallpapers/thumbnails/neon-valley.webp';
import silentCircuitThumbnail from '@/assets/wallpapers/thumbnails/silent-circuit.webp';
import indigoFoldsThumbnail from '@/assets/wallpapers/thumbnails/indigo-folds.webp';
import cloudRoamingThumbnail from '@/assets/wallpapers/thumbnails/cloud-roaming.webp';
import duneSphereThumbnail from '@/assets/wallpapers/thumbnails/dune-sphere.webp';
import oceanCloudsThumbnail from '@/assets/wallpapers/thumbnails/ocean-clouds.webp';
import blushLeavesThumbnail from '@/assets/wallpapers/thumbnails/blush-leaves.webp';
import whiteWildernessThumbnail from '@/assets/wallpapers/thumbnails/white-wilderness.webp';
import roseQuartzThumbnail from '@/assets/wallpapers/thumbnails/rose-quartz.webp';
import silverVeinsThumbnail from '@/assets/wallpapers/thumbnails/silver-veins.webp';
import dawnArcThumbnail from '@/assets/wallpapers/thumbnails/dawn-arc.webp';
import tidalLinesThumbnail from '@/assets/wallpapers/thumbnails/tidal-lines.webp';

const SCENE_VIDEOS: Partial<Record<WallpaperId, string>> = {
  'cindy-window': cindyWindowVideo,
  'cindy-studio': cindyStudioVideo,
  'cindy-dream': cindyDreamVideo,
};

export function getWallpaperVideo(id: WallpaperId): string | undefined {
  return SCENE_VIDEOS[id];
}

export function isSceneWallpaper(id: WallpaperId): boolean {
  return id === 'cindy-window' || id === 'cindy-studio' || id === 'cindy-dream';
}

/** Decorative artwork; the application applies a theme-derived readability veil. */
const BUILTIN_WALLPAPER_BACKGROUNDS: Partial<Record<WallpaperId, string>> = {
  'cindy-window': `url("${cindyWindow}")`,
  'cindy-studio': `url("${cindyStudio}")`,
  'cindy-dream': `url("${cindyDream}")`,
  'wheatfield-watch': `url("${wheatfieldWatch}")`,
  'teacup-cat': `url("${teacupCat}")`,
  'moon-solitude': `url("${moonSolitude}")`,
  'night-launch': `url("${nightLaunch}")`,
  'stardust-vortex': `url("${stardustVortex}")`,
  'silent-orbits': `url("${silentOrbits}")`,
  'dune-dawn': `url("${duneDawn}")`,
  'planet-dawn': `url("${planetDawn}")`,
  'neon-valley': `url("${neonValley}")`,
  'silent-circuit': `url("${silentCircuit}")`,
  'indigo-folds': `url("${indigoFolds}")`,
  'cloud-roaming': `url("${cloudRoaming}")`,
  'dune-sphere': `url("${duneSphere}")`,
  'ocean-clouds': `url("${oceanClouds}")`,
  'blush-leaves': `url("${blushLeaves}")`,
  'white-wilderness': `url("${whiteWilderness}")`,
  'rose-quartz': `url("${roseQuartz}")`,
  'silver-veins': `url("${silverVeins}")`,
  'dawn-arc': `url("${dawnArc}")`,
  'tidal-lines': `url("${tidalLines}")`,
};

export function getBuiltinWallpaperBackground(id: WallpaperId): string | undefined {
  return BUILTIN_WALLPAPER_BACKGROUNDS[id];
}

/** Picker previews avoid decoding every full-resolution still at once. */
const BUILTIN_WALLPAPER_THUMBNAILS: Partial<Record<WallpaperId, string>> = {
  'wheatfield-watch': `url("${wheatfieldWatchThumbnail}")`,
  'teacup-cat': `url("${teacupCatThumbnail}")`,
  'moon-solitude': `url("${moonSolitudeThumbnail}")`,
  'night-launch': `url("${nightLaunchThumbnail}")`,
  'stardust-vortex': `url("${stardustVortexThumbnail}")`,
  'silent-orbits': `url("${silentOrbitsThumbnail}")`,
  'dune-dawn': `url("${duneDawnThumbnail}")`,
  'planet-dawn': `url("${planetDawnThumbnail}")`,
  'neon-valley': `url("${neonValleyThumbnail}")`,
  'silent-circuit': `url("${silentCircuitThumbnail}")`,
  'indigo-folds': `url("${indigoFoldsThumbnail}")`,
  'cloud-roaming': `url("${cloudRoamingThumbnail}")`,
  'dune-sphere': `url("${duneSphereThumbnail}")`,
  'ocean-clouds': `url("${oceanCloudsThumbnail}")`,
  'blush-leaves': `url("${blushLeavesThumbnail}")`,
  'white-wilderness': `url("${whiteWildernessThumbnail}")`,
  'rose-quartz': `url("${roseQuartzThumbnail}")`,
  'silver-veins': `url("${silverVeinsThumbnail}")`,
  'dawn-arc': `url("${dawnArcThumbnail}")`,
  'tidal-lines': `url("${tidalLinesThumbnail}")`,
};

export function getBuiltinWallpaperPreview(id: WallpaperId): string | undefined {
  return BUILTIN_WALLPAPER_THUMBNAILS[id] ?? getBuiltinWallpaperBackground(id);
}
