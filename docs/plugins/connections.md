# Connections

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Connections** tab of the Activity dock ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/connections)

How regions are connected, as a matrix, as numbers for each region, and as balls and sticks in the 3-D view. The panel is in the **Activity** dock, under **Connections**.

## What you need
A map of **regions**: a segmentation layer, such as a cortical parcellation, over your data. The regions the layer shows are taken: all of them, or the ones you have chosen in it. If the map also labels white matter or fluid, choose only the grey-matter regions first.

## From streamlines
Choose the regions and the streamlines, then **Make the matrix**. The streamlines the layer shows are read whole, and each counts between the regions its two ends are in. An end belongs to the nearest region within the distance you give (4 mm at first). A streamline with an end in none is left out, and the panel says how many were. You get:
- **Streamlines**: how many join two regions
- **Streamlines for each cm³ of the two regions**: large regions catch more
- **Streamlines over their length**: the sum of 1 / length
- **Mean length**, and the mean of an image along them, such as FA, if you chose one

The numbers are those of MRtrix3's tck2connectome; it gives the count for a volume in voxels rather than cm³.

## From time courses
Choose the regions and an image over time (fMRI, calcium). Each region's mean course is found, what you ask is taken off it, and every two are compared.
- **Correlation**, or **partial correlation**: what is left between two regions once every other region is accounted for.
- **Shrink towards none** steadies the result when time points are few.
- **Take off**: a straight line, drifts slower than a time you give, and courses from a file. A table from fMRIPrep opens as it is: head movement, fluid and white matter are ticked to begin with.
- **Between time points**: check it. Many files say 1 second when nobody filled it in.

The numbers are nilearn's. A correlation says two regions vary together, not that one drives the other or that fibres join them.

## From a file
A square of numbers (CSV, or separated by tabs or spaces), with the regions' names along the top or the left, or without. Rows are matched to the layer's regions by name, else by number. The two halves must be the same, or one empty.

## The matrix
Point at an entry to read it. Click it to choose its two regions, or click the diagonal for one region. **By group** puts regions of one group side by side.

**Links** says which entries count as links: the strongest few in a hundred of all there could be, or those of at least a value. The measures and the sticks are of the links only. Entries below 0 are never links.

## The regions' numbers
Click a title to sort by it, or a row to choose that region.
- **Links** and **Strength**: how many links, and their weights added up
- **Clustering**: how strongly its neighbours are linked to one another
- **Between**: the share of shortest ways that pass through it
- **Group**: regions more linked to one another than to the rest (Louvain's method, the best of 20 tries)
- **Spread**: how evenly its links are spread over the groups

Above them, of the whole network:
- **Density**: the share of the links there could be
- **Transitivity**: how often two regions linked to a third are linked to each other, weighted
- **Efficiency**: the mean, over every two regions, of 1 / the shortest way between them; 1 would be every two linked as strongly as the strongest
- **Mean way**: the mean shortest way between two regions that are joined at all
- **Modularity**: how much more weight lies within the groups than chance would put there; 0 is no more

The length of a link is the strongest link's weight over its own, so the strongest is 1 long.

A strong link is a short way. All of them depend on which links you keep, so compare networks kept to the same share.

## In the 3-D view
A ball at the middle of each region, and a stick for each link, thicker for a stronger one. **Size by** and **Colour by** take any of the measures. Click a ball, or a row, and only its links stay. Click it again for all. The balls belong to the region layer: hide it and they go too.

## How large
At most 2,000 regions, on a map of up to 134 million voxels (a coarser level is read of a larger one). Streamlines are read a part at a time, so there may be millions. The matrix is not kept in the link: save it as CSV, and open that.

## Methods
- Correlation shrunk: Ledoit and Wolf, Journal of Multivariate Analysis 2004.
- Measures: Rubinov and Sporns, NeuroImage 2010. Groups: Blondel and others, 2008.
