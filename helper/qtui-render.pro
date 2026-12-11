QT += core gui widgets

CONFIG += console warn_on
greaterThan(QT_MAJOR_VERSION, 5): CONFIG += c++17
else: CONFIG += c++11
CONFIG -= app_bundle

TARGET = qtui-render
TEMPLATE = app

# ---------------------------------------------------------------- QtUiTools
# 不用 "QT += uitools"，因为那要求 Qt 安装目录里存在 qttools 的 mkspecs 模块描述，
# 有些发行版把它拆成单独的包。这里手动探测，并允许从命令行指定：
#   qmake qtui-render.pro QTUI_UITOOLS_INCLUDE=/path/QtUiTools \
#                         QTUI_UITOOLS_LIB=/path/libQt5UiTools.a
isEmpty(QTUI_UITOOLS_INCLUDE) {
    INCLUDEPATH += $$[QT_INSTALL_HEADERS]/QtUiTools
} else {
    INCLUDEPATH += $$QTUI_UITOOLS_INCLUDE
}

isEmpty(QTUI_UITOOLS_LIB) {
    greaterThan(QT_MAJOR_VERSION, 5): LIBS += -lQt6UiTools
    else: LIBS += -lQt5UiTools
} else {
    LIBS += $$QTUI_UITOOLS_LIB
}

SOURCES += qtui-render.cpp
HEADERS += $$files($$PWD/*.h)
