const s=/\.(h5|hdf5|he5|nwb|ims)$/i,c=/^(.*)~([^~]+)\.hdfimage$/,h=(a,e)=>`${a}~${e.replace(/^\//,"").replaceAll("/","+")}.hdfimage`;export{s as H,c as a,h as p};
