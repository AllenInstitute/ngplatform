/** The names of HDF5 files with images in them, and of one image of several (see hdf_images.ts); apart, so that the page need not load the reader. */
export const HDF_FILE = /\.(h5|hdf5|he5|nwb|ims)$/i;
/** One image of a file that holds several. */
export const HDF_PART = /^(.*)~([^~]+)\.hdfimage$/;

/** The name of the file that stands for one image of `file`. */
export const partName = (file: string, path: string): string => `${file}~${path.replace(/^\//, "").replaceAll("/", "+")}.hdfimage`;
