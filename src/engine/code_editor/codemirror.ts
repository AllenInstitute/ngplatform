/** CodeMirror itself, from the fork's packages, with the parts Neuroglancer's shader box and state editor use: fetched by stand_in.ts. */
import CodeMirror from "codemirror-itself/lib/codemirror.js";
import "codemirror-itself/mode/javascript/javascript.js";
import "codemirror-itself/addon/lint/lint.js";
import "codemirror-itself/addon/fold/foldcode.js";
import "codemirror-itself/addon/fold/foldgutter.js";
import "codemirror-itself/addon/fold/brace-fold.js";
import type { CodeMirror as Api } from "./stand_in.js";

export default CodeMirror as Api;
