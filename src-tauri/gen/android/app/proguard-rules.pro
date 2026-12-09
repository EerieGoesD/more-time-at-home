# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# Called from Rust by name through JNI (set_window_theme, open_file and
# print_page in src/lib.rs). Nothing in Kotlin calls them, so without this a
# release build strips them: the bars stop following the theme, the calendar
# file no longer opens and Print does nothing, with no error anywhere.
-keepclassmembers class com.eeriegoesd.moretimeathome.MainActivity {
    public void setAppTheme(boolean);
    public void viewFile(java.lang.String, java.lang.String);
    public void printPage(android.webkit.WebView);
}
