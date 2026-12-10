# Methods the web page calls (window.NoteFlowNative.*) must keep their names.
-keepattributes JavascriptInterface
-keepclassmembers class app.noteflow.android.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
# Keep readable stack traces in Play Console / crash reports.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
