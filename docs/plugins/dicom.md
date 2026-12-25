# DICOM

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **DICOM** panel in the Tools section ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/dicom)

Search an archive of scans, open a series from it, send files back, and read DICOM reports. DICOM files on this computer need no plugin: **Open → Folder…** reads them ([DICOM scans](../guide/data.md#dicom-scans)).

## An archive
An archive is a hospital's or lab's store of scans. This works with those that answer over **DICOMweb**, such as Orthanc, dcm4chee and Google's Healthcare API.

1. Type its DICOMweb address, such as `https://pacs.example.org/dicom-web`, and press **Use**.
2. Sign in if it asks: a name and password, or a token with the name left empty. The sign-in is kept until you close the tab.
3. Search by any part of the patient's name, the patient's number, dates or the kind of scan.
4. Click a study, tick its series and press **Open**. Tick a segmentation together with its scan, so that it lies on the scan's grid.

What is read stays in this browser, for this visit. It is not in the link: whoever opens the link sees no scan.

**Send files…** keeps DICOM files in the archive: a segmentation, outlines or a report saved here. They go to the study of the scan they were drawn on.

## When the archive cannot be reached
Many archives do not let web pages read them. A computer paired in Settings → Compute can stand between: start its runner with

```
python -m ngplatform_runner --root ~/data \
  --service dicomweb="python -m ngplatform_runner.dicomweb_service --to http://localhost:8042/dicom-web --login ~/.archive-login"
```

Then press **Through** and the computer's name. The file after `--login` holds `name:password` and must be readable by you alone; leave it out to sign in from the page. It only reads the archive: add `--send` to send files too.

## Reports
A structured report holds findings and measures. Reports in a folder you opened are listed by themselves; **Open a report…** reads others. **Save as text** writes the list as it is shown.

## Saving labels as DICOM
Labels drawn with **Segmentation** on a DICOM scan can be saved as a DICOM segmentation, as radiotherapy outlines, and with a report of each segment's volume and brightness: choose the format under Save.

This is for research, not for diagnosis or treatment.
