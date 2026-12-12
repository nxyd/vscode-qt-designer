// qtui-render - renders a Qt Designer .ui file into a real PNG and dumps the widget tree as JSON.
//
// Design notes:
//  * QUiLoader loads the .ui at runtime, so neither uic nor a compiler is involved (~70 ms per frame).
//  * Custom widgets are degraded to the <extends> base class declared in <customwidgets>,
//    so the original .ui is not touched at all and line numbers stay exact.
//  * Unknown classes fall back to a QWidget placeholder, the preview never fails.
//  * Resources (:/res/...) are registered at runtime with QResource::registerResource.
//  * Output: one JSON on stdout with the base64 PNG, the widget tree and the runtime properties.
//
// Usage:
//   qtui-render --ui form.ui [--rcc a.rcc]... [--png out.png] [--overrides ov.json]
//
// Exit codes: 0 ok; 2 cannot open the .ui; 3 load failed; 4 render failed.

#include <QApplication>
#include <QAbstractSpinBox>
#include <QCheckBox>
#include <QCommandLinkButton>
#include <QDoubleSpinBox>
#include <QFontInfo>
#include <QFontDatabase>
#include <QGroupBox>
#include <QLabel>
#include <QLayout>
#include <QPixmapCache>
#include <QGridLayout>
#include <QHeaderView>
#include <QBoxLayout>
#include <QFormLayout>
#include <QTextDocument>
#include <QLineEdit>
#include <QPlainTextEdit>
#include <QProgressBar>
#include <QRadioButton>
#include <QSpinBox>
#include <QStyleOption>
#include <QTextEdit>
#include <QToolButton>

#include <algorithm>
#include <limits>
#include <memory>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QFont>
#include <QBuffer>
#include <QFrame>
#include <QKeySequence>
#include <QSizePolicy>
#include <QVariant>
#include <QIcon>
#include <QJsonArray>
#include <QTabBar>
#include <QTabWidget>
#include <QTableView>
#include <QTreeView>
#include <QStackedWidget>
#include <QToolBox>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMetaProperty>
#include <QMdiArea>
#include <QMdiSubWindow>
#include <QMainWindow>
#include <QDockWidget>
#include <QHoverEvent>
#include <QPainter>
#include <QPixmap>
#include <QResource>
#include <QRegularExpression>
#include <QScrollBar>
#include <QScreen>
#include <QStyle>
#include <QStyleFactory>
#include <QTextStream>
#include <QUiLoader>
#include <QWidget>
#include <QWindow>
#include <QXmlStreamReader>

#include <cstdio>
#include "cursorlocale.h"
#include "paletteeditor.h"

// ---------------------------------------------------------------- global maps

// class -> base class, taken from <customwidgets> of the .ui
static QHash<QString, QString> g_customBases;
// built-in fallback for "pseudo widgets" without source code
static QHash<QString, QString> g_builtinBases = {
    {QStringLiteral("Line"), QStringLiteral("QFrame")},
};

// widgets marked by createWidget, frameShape is applied after loading (by orientation)
static const char *kLineMark = "qtuiLineMark";
static const char *kUnknownMark = "qtuiUnknownClass";
static const char *kAuthoredStyleSheet = "qtuiAuthoredStyleSheet";
static const char *kDesignerTabPage = "qtuiDesignerTabPage";

// QResource is process-global state; a frame's resources can only be unloaded once the form is gone.
struct FrameResources {
    QStringList loaded;

    ~FrameResources()
    {
        for (const QString &path : loaded)
            QResource::unregisterResource(path);
    }
};

// ------------------------------------------------------------------ utilities

static QString variantToString(const QVariant &v, const QMetaProperty &mp)
{
    switch (v.type()) {
    case QVariant::Bool:
        return v.toBool() ? QStringLiteral("true") : QStringLiteral("false");
    case QVariant::Int:
    case QVariant::UInt:
    case QVariant::LongLong:
    case QVariant::ULongLong:
        if (mp.isEnumType())
            return QString::fromLatin1(mp.enumerator().valueToKey(v.toInt()));
        return v.type() == QVariant::ULongLong ? QString::number(v.toULongLong()) : QString::number(v.toLongLong());
    case QVariant::Double:
        return QString::number(v.toDouble(), 'g', 15);
    case QVariant::Date:
        return v.toDate().toString(Qt::ISODate);
    case QVariant::Time:
        return v.toTime().toString(Qt::ISODate);
    case QVariant::DateTime:
        return v.toDateTime().toString(QStringLiteral("yyyy-MM-dd'T'HH:mm:ss"));
    case QVariant::Size: {
        const QSize s = v.toSize();
        return QStringLiteral("%1x%2").arg(s.width()).arg(s.height());
    }
    case QVariant::Point: {
        const QPoint p = v.toPoint();
        return QStringLiteral("%1,%2").arg(p.x()).arg(p.y());
    }
    case QVariant::Rect: {
        const QRect r = v.toRect();
        return QStringLiteral("%1,%2,%3,%4")
            .arg(r.x()).arg(r.y()).arg(r.width()).arg(r.height());
    }
    case QVariant::Font:
        return v.value<QFont>().toString();
    case QVariant::SizePolicy: {
        const QSizePolicy sp = v.value<QSizePolicy>();
        return QStringLiteral("%1/%2")
            .arg(int(sp.horizontalPolicy()))
            .arg(int(sp.verticalPolicy()));
    }
    case QVariant::Icon:
        return v.value<QIcon>().isNull() ? QStringLiteral("(null)") : QStringLiteral("(icon)");
    case QVariant::Pixmap:
        return v.value<QPixmap>().isNull() ? QStringLiteral("(null)") : QStringLiteral("(pixmap)");
    case QVariant::Cursor:
        return qtui::cursorKey(v.value<QCursor>());
    case QVariant::KeySequence:
        return v.value<QKeySequence>().toString(QKeySequence::PortableText);
    default:
        break;
    }
    if (v.type() == QVariant::UserType)
        return QStringLiteral("(%1)").arg(QString::fromLatin1(v.typeName()));
    return v.toString();
}

static QJsonObject compoundValues(const QVariant &value)
{
    if (value.type() == QVariant::Brush || value.type() == QVariant::Color) {
        const bool isBrush = value.type() == QVariant::Brush;
        const QBrush brush = isBrush ? value.value<QBrush>() : QBrush(value.value<QColor>());
        const QColor color = brush.color();
        QJsonObject out{{"red", color.red()}, {"green", color.green()}, {"blue", color.blue()}, {"alpha", color.alpha()}};
        if (isBrush) { out["style"] = paletteeditor::brushStyleName(brush.style()); }
        return out;
    }
    if (value.type() == QVariant::RectF) {
        const QRectF rect = value.toRectF();
        return {{"x",rect.x()},{"y",rect.y()},{"width",rect.width()},{"height",rect.height()}};
    }
    if (value.type() == QVariant::PointF) { const auto p = value.toPointF(); return {{"x",p.x()},{"y",p.y()}}; }
    if (value.type() == QVariant::SizeF) { const auto s = value.toSizeF(); return {{"width",s.width()},{"height",s.height()}}; }
    if (value.type() == QVariant::Char) { return {{"unicode",int(value.toChar().unicode())}}; }
    if (value.type() == QVariant::StringList) {
        const auto items = value.toStringList();
        return {{"count", items.size()}, {"entries",QString::fromUtf8(QJsonDocument(QJsonArray::fromStringList(items)).toJson(QJsonDocument::Compact))}};
    }
    if (value.type() == QVariant::Locale) { return qtui::localeParts(value.toLocale()); }
    if (value.type() == QVariant::Cursor) { return {{QStringLiteral("shape"), qtui::cursorKey(value.value<QCursor>())}}; }
    if (value.type() == QVariant::Font) {
        const QFont font = value.value<QFont>();
        const auto strategy = font.styleStrategy();
        return {
            {QStringLiteral("family"), font.family()},
            {QStringLiteral("pointsize"), font.pointSize()},
            {QStringLiteral("bold"), font.bold()},
            {QStringLiteral("italic"), font.italic()},
            {QStringLiteral("underline"), font.underline()},
            {QStringLiteral("strikeout"), font.strikeOut()},
            {QStringLiteral("kerning"), font.kerning()},
            {QStringLiteral("stylestrategy"), (strategy & QFont::NoAntialias) ? QStringLiteral("NoAntialias")
                : (strategy & QFont::PreferAntialias) ? QStringLiteral("PreferAntialias") : QStringLiteral("PreferDefault")}
        };
    }
    if (value.type() == QVariant::SizePolicy) {
        const QSizePolicy policy = value.value<QSizePolicy>();
        return {
            {QStringLiteral("hsizetype"), int(policy.horizontalPolicy())},
            {QStringLiteral("vsizetype"), int(policy.verticalPolicy())},
            {QStringLiteral("horstretch"), policy.horizontalStretch()},
            {QStringLiteral("verstretch"), policy.verticalStretch()}
        };
    }
    return {};
}

static QString encodePng(const QPixmap &pixmap)
{
    QByteArray bytes;
    QBuffer buffer(&bytes);
    buffer.open(QIODevice::WriteOnly);
    // For PNG this sets the lossless compression effort, not the image quality.
    pixmap.save(&buffer, "PNG", 65);
    return QString::fromLatin1(bytes.toBase64());
}

static QJsonObject logicalSize(const QSize &size)
{
    return {{QStringLiteral("w"), size.width()}, {QStringLiteral("h"), size.height()}};
}

static QJsonObject pageArrow(QWidget *parent, Qt::ArrowType arrow, bool enabled)
{
    QToolButton button(parent);
    button.setArrowType(arrow);
    button.setAutoRaise(true);
    button.setEnabled(enabled);
    button.resize(button.sizeHint());
    const qreal dpr = parent->devicePixelRatioF();
    QPixmap pixmap(qRound(button.width() * dpr), qRound(button.height() * dpr));
    pixmap.setDevicePixelRatio(dpr);
    pixmap.fill(Qt::transparent);
    button.render(&pixmap, QPoint(), QRegion(), QWidget::DrawChildren);
    auto frame = logicalSize(button.size());
    frame[QStringLiteral("png")] = encodePng(pixmap);
    return frame;
}


// ---------------------------------------------------------------- QUiLoader

class PreviewLoader : public QUiLoader
{
public:
    QSet<QWidget *> declaredWidgets;
    PreviewLoader(const QSet<QString> &nativeWidgets, const QSet<QString> &customContainers)
        : nativeWidgets(nativeWidgets), customContainers(customContainers)
    {
    }

    QWidget *createWidget(const QString &className, QWidget *parent = nullptr,
                          const QString &name = QString()) override
    {
        // 1) custom widget declared in the .ui -> base class
        QString target = g_customBases.value(className);
        if (target.isEmpty())
            target = g_builtinBases.value(className);

        QWidget *w = target.isEmpty() ? nullptr : QUiLoader::createWidget(target, parent, name);
        if (w) {
            if (className == QLatin1String("Line"))
                w->setProperty(kLineMark, true);
            w->setProperty(kUnknownMark, className);
        } else {
            w = QUiLoader::createWidget(className, parent, name);
            if (!w) {
                w = new QWidget(parent);
                w->setObjectName(name);
                w->setProperty(kUnknownMark, className);
            }
        }

        // Designer attaches its outline to managed containers. A page supplied
        // to a container extension is owned by that extension instead.
        const bool managed = parent ? !hostsDesignerPages(parent) : className != QLatin1String("QWidget");
        if (managed && needsDesignerFrame(w, className)) {
            w->installEventFilter(this);
        }
        declaredWidgets.insert(w);
        return w;
    }

protected:
    bool eventFilter(QObject *object, QEvent *event) override
    {
        if (event->type() == QEvent::Paint) {
            auto *widget = static_cast<QWidget *>(object);
            // Designer uses the layout decoration for non-native QWidget wrappers.
            const bool layoutWrapper = widget->metaObject() == &QWidget::staticMetaObject
                && widget->layout() && !widget->property(kUnknownMark).isValid()
                && !nativeWidgets.contains(widget->objectName());
            if (!layoutWrapper) {
                QPainter painter(widget);
                painter.setPen(QPen(QColor(0, 0, 0, 32), 0, Qt::DotLine));
                painter.drawRect(0, 0, widget->width() - 1, widget->height() - 1);
            }
        }
        return QUiLoader::eventFilter(object, event);
    }

private:
    static bool hostsDesignerPages(const QWidget *parent)
    {
        return parent->inherits("QMainWindow") || parent->inherits("QTabWidget")
            || parent->inherits("QStackedWidget") || parent->inherits("QToolBox")
            || parent->inherits("QScrollArea") || parent->inherits("QDockWidget")
            || parent->inherits("QMdiArea") || parent->inherits("QWizard");
    }

    bool needsDesignerFrame(const QWidget *widget, const QString &className) const
    {
        // The Qt Designer widget database classifies containers by registered
        // class; inheriting QFrame alone does not make a QLabel a container.
        static const QSet<QString> outlinedContainers = {
            QStringLiteral("QWidget"), QStringLiteral("QFrame"), QStringLiteral("QScrollArea"),
            QStringLiteral("QSplitter"), QStringLiteral("QMdiArea"), QStringLiteral("QWizardPage"),
        };
        if (outlinedContainers.contains(className))
            return true;
        return customContainers.contains(className) && !widget->inherits("QDialog")
            && !widget->inherits("QGroupBox") && !widget->inherits("QMainWindow")
            && !widget->inherits("QDockWidget") && !widget->inherits("QTabWidget")
            && !widget->inherits("QStackedWidget") && !widget->inherits("QToolBox");
    }

    const QSet<QString> &nativeWidgets;
    const QSet<QString> &customContainers;
};

// -------------------------------------------------------- reading .ui metadata

struct LayoutSizing {
    QString stretch, rowStretch, columnStretch, rowMinimum, columnMinimum;
};

static uint fontMask(const QFont &font)
{
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
    return font.resolve();
#else
    return font.resolveMask();
#endif
}

static void setFontMask(QFont &font, uint mask)
{
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
    font.resolve(mask);
#else
    font.setResolveMask(mask);
#endif
}

static uint readFontFields(QXmlStreamReader &xml)
{
    uint mask = 0;
    while (xml.readNextStartElement()) {
        const QString field = xml.name().toString().toLower();
        const QString value = xml.readElementText(QXmlStreamReader::SkipChildElements);
        if (field == QLatin1String("family") && !value.isEmpty()) {
            mask |= QFont::FamilyResolved;
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
            mask |= QFont::FamiliesResolved;
#endif
        } else if (field == QLatin1String("pointsize") && value.toInt() > 0) {
            mask |= QFont::SizeResolved;
        } else if (field == QLatin1String("bold") || (field == QLatin1String("weight") && value.toInt() > 0)) {
            mask |= QFont::WeightResolved;
        } else if (field == QLatin1String("italic")) {
            mask |= QFont::StyleResolved;
        } else if (field == QLatin1String("underline")) {
            mask |= QFont::UnderlineResolved;
        } else if (field == QLatin1String("strikeout")) {
            mask |= QFont::StrikeOutResolved;
        } else if (field == QLatin1String("kerning")) {
            mask |= QFont::KerningResolved;
        } else if (field == QLatin1String("stylestrategy") || field == QLatin1String("antialiasing")) {
            mask |= QFont::StyleStrategyResolved;
        }
    }
    return mask;
}

struct UiMeta {
    QHash<QString, LayoutSizing> layoutSizing;
    QSet<QString> layoutNames;
    QHash<QString, QString> customBases; // class -> extends
    QSet<QString> customContainers;
    QSet<QString> nativeWidgets;
    QStringList rccIncludes;             // <resources><include location=.../>
    QSet<QString> imageResourcePaths;    // Only paths actually named by image properties in this form.
    QHash<QString, QString> lineOrientation; // Line widget name -> Qt::Horizontal / Qt::Vertical
    QHash<QString, uint> explicitFontFields;
    bool hasStyleSheet = false;
};

static UiMeta readUiMeta(const QString &path)
{
    UiMeta meta;
    QFile f(path);
    if (!f.open(QIODevice::ReadOnly | QIODevice::Text))
        return meta;

    QXmlStreamReader xml(&f);
    QString section; // currently inside customwidgets or resources
    QString curClass;
    QString curProperty;       // the <property name=...> we are inside of
    QStringList widgetClasses; // open <widget> elements, innermost last
    QStringList widgetNames;
    QStringList elements;
    bool readingImagePath = false;
    QString imagePath;
    while (!xml.atEnd()) {
        xml.readNext();
        if (xml.isStartElement()) {
            const auto tag = xml.name();
            elements.append(tag.toString());
            readingImagePath = tag == QLatin1String("pixmap") || tag == QLatin1String("iconset")
                || (elements.size() >= 2 && elements.at(elements.size() - 2) == QLatin1String("iconset"))
                || (tag == QLatin1String("string") && curProperty.contains(QLatin1String("sprite"), Qt::CaseInsensitive));
            imagePath.clear();
            if (tag == QLatin1String("customwidgets"))
                section = QStringLiteral("cw");
            else if (tag == QLatin1String("resources"))
                section = QStringLiteral("res");
            else if (tag == QLatin1String("widget")) {
                const auto attrs = xml.attributes();
                widgetClasses << attrs.value(QStringLiteral("class")).toString();
                widgetNames << attrs.value(QStringLiteral("name")).toString();
                if (attrs.hasAttribute(QStringLiteral("native"))) {
                    meta.nativeWidgets.insert(widgetNames.last());
                }
                curProperty.clear();
            } else if (tag == QLatin1String("property")) {
                curProperty = xml.attributes().value(QStringLiteral("name")).toString();
                if (curProperty == QLatin1String("styleSheet")) { meta.hasStyleSheet = true; }
            } else if (tag == QLatin1String("font") && curProperty == QLatin1String("font")
                       && elements.size() >= 3 && elements.at(elements.size() - 2) == QLatin1String("property")
                       && elements.at(elements.size() - 3) == QLatin1String("widget") && !widgetNames.isEmpty()) {
                const uint mask = readFontFields(xml);
                if (mask) { meta.explicitFontFields.insert(widgetNames.last(), mask); }
            } else if (tag == QLatin1String("enum") && curProperty == QLatin1String("orientation")
                       && !widgetClasses.isEmpty()
                       && widgetClasses.last() == QLatin1String("Line")) {
                // QUiLoader drops this Designer-only property, so the direction is read here.
                const QString value = xml.readElementText();
                if (!value.isEmpty() && !widgetNames.isEmpty())
                    meta.lineOrientation.insert(widgetNames.last(), value);
                curProperty.clear();
            } else if (tag == QLatin1String("layout")) {
                const auto attrs = xml.attributes();
                const QString name = attrs.value(QStringLiteral("name")).toString();
                if (name.isEmpty())
                    continue;
                // Duplicate names cannot be attributed to a single runtime layout safely.
                if (meta.layoutNames.contains(name)) {
                    meta.layoutSizing.remove(name);
                    continue;
                }
                meta.layoutNames.insert(name);
                const LayoutSizing sizing{
                    attrs.value(QStringLiteral("stretch")).toString(),
                    attrs.value(QStringLiteral("rowstretch")).toString(),
                    attrs.value(QStringLiteral("columnstretch")).toString(),
                    attrs.value(QStringLiteral("rowminimumheight")).toString(),
                    attrs.value(QStringLiteral("columnminimumwidth")).toString(),
                };
                if (!sizing.stretch.isEmpty() || !sizing.rowStretch.isEmpty() || !sizing.columnStretch.isEmpty()
                    || !sizing.rowMinimum.isEmpty() || !sizing.columnMinimum.isEmpty())
                    meta.layoutSizing.insert(name, sizing);
            } else if (tag == QLatin1String("customwidget"))
                curClass.clear();
            else if (tag == QLatin1String("class") && section == QLatin1String("cw"))
                curClass = xml.readElementText();
            else if (tag == QLatin1String("extends") && section == QLatin1String("cw")) {
                if (!curClass.isEmpty())
                    meta.customBases.insert(curClass, xml.readElementText());
            } else if (tag == QLatin1String("container") && section == QLatin1String("cw")) {
                if (xml.readElementText().trimmed() == QLatin1String("1") && !curClass.isEmpty())
                    meta.customContainers.insert(curClass);
            } else if (tag == QLatin1String("include") && section == QLatin1String("res")) {
                const QString loc = xml.attributes().value(QStringLiteral("location")).toString();
                if (!loc.isEmpty())
                    meta.rccIncludes << loc;
            }
            if (xml.isEndElement()) { elements.removeLast(); }
        } else if (xml.isCharacters() && readingImagePath) {
            imagePath += xml.text().toString();
        } else if (xml.isEndElement()) {
            if (readingImagePath) {
                const QString path = imagePath.trimmed();
                if (path.startsWith(QLatin1String(":/"))) { meta.imageResourcePaths.insert(path); }
                readingImagePath = false;
            }
            elements.removeLast();
            const auto tag = xml.name();
            if (tag == QLatin1String("customwidgets") || tag == QLatin1String("resources"))
                section.clear();
            else if (tag == QLatin1String("widget")) {
                if (!widgetClasses.isEmpty())
                    widgetClasses.removeLast();
                if (!widgetNames.isEmpty())
                    widgetNames.removeLast();
                curProperty.clear();
            } else if (tag == QLatin1String("property"))
                curProperty.clear();
        }
    }
    return meta;
}

struct TypeStyleRule {
    QByteArray widgetClass;
    QString css;
};

// Independent type selectors can be applied to their matching widgets without replacing
// the native style of unrelated widgets. Keep Qt's application-wide cascade for other QSS.
static QVector<TypeStyleRule> independentStyleRules(const QString &css)
{
    static const QRegularExpression selector(QStringLiteral(R"(^[A-Za-z_][A-Za-z_0-9]*(?::(?:!|:)?[A-Za-z_][A-Za-z_0-9-]*)*$)"));
    // Capture selectors separately so a complete rule is preserved, including the value of url().
    static const QRegularExpression block(QStringLiteral(R"(\G\s*([^{}]+)\{[^{}]*\})"));
    static const QRegularExpression type(QStringLiteral(R"(^[A-Za-z_][A-Za-z_0-9]*)"));
    QVector<TypeStyleRule> rules;
    int cursor = 0;
    const QString text = css.trimmed();
    while (cursor < text.size()) {
        const auto match = block.match(text, cursor);
        if (!match.hasMatch()) { return {}; }
        const QString name = match.captured(1).trimmed();
        if (!selector.match(name).hasMatch()) { return {}; }
        rules.append({type.match(name).captured().toLatin1(), match.captured()});
        cursor = match.capturedEnd();
    }
    return rules;
}

// ------------------------------------------------ global style sheet diagnostics

struct StyleSheetIssue {
    QString code;
    QString detail;
};

// Qt prints a broken style sheet through qWarning while it parses it. The resident renderer
// serves several requests over one stderr stream, so a line cannot be attributed to a frame;
// the messages are collected here instead and travel back with the request result.
static QStringList g_styleSheetMessages;

static bool isStyleSheetMessage(const QString &message)
{
    static const QRegularExpression relevant(
        QStringLiteral(R"((?i)style\s*sheet|stylesheet|could not parse|unknown property)"));
    return relevant.match(message).hasMatch();
}

/**
 * Parse the sheet with the real Qt parser inside a hidden probe widget. Setting the
 * application sheet makes Qt wrap the application style, so polishing the probe runs the
 * style sheet proxy and the sheet is really parsed. Nothing is painted and the previous
 * application sheet is restored, so the preview itself is not affected.
 */
static QStringList probeStyleSheetMessages(const QString &css)
{
    QStringList messages;
    if (css.trimmed().isEmpty())
        return messages;
    const QString previous = qApp->styleSheet();
    const QtMessageHandler previousHandler = qInstallMessageHandler(
        [](QtMsgType type, const QMessageLogContext &, const QString &message) {
            if (type == QtWarningMsg || type == QtCriticalMsg)
                g_styleSheetMessages << message;
        });
    g_styleSheetMessages.clear();
    {
        QWidget probe;
        qApp->setStyleSheet(css);
        probe.ensurePolished();
        probe.style()->polish(&probe);
    }
    qInstallMessageHandler(previousHandler);
    qApp->setStyleSheet(previous);
    for (const QString &raw : g_styleSheetMessages) {
        const QString text = raw.trimmed();
        if (text.isEmpty() || !isStyleSheetMessage(text) || messages.contains(text))
            continue;
        messages << (text.size() > 300 ? text.left(300) + QStringLiteral("...") : text);
        if (messages.size() >= 4)
            break;
    }
    g_styleSheetMessages.clear();
    return messages;
}

/**
 * Conservative structure check of the global sheet. Only what clearly makes Qt drop rules is
 * reported: a whole-sheet quote wrapper (the argument of a pasted setStyleSheet("...")), a
 * pasted C++ call, unbalanced braces and an unclosed url(. Quotes that belong to a value
 * (url(":/x.png"), font-family: "Arial") are never touched, and a valid rule that simply
 * matches no widget is not a problem.
 */
static QVector<StyleSheetIssue> styleSheetStructureIssues(const QString &css)
{
    QVector<StyleSheetIssue> issues;
    const QString text = css.trimmed();
    if (text.isEmpty())
        return issues;

    const QChar first = text.at(0);
    if ((first == QLatin1Char('"') || first == QLatin1Char('\'')) && text.size() >= 2
        && text.at(text.size() - 1) == first)
        issues.append({QStringLiteral("quotedWrapper"), QString()});
    // A pasted C++ call, but only where one can really start: at the beginning of the sheet
    // (leading comments allowed) and with an optional receiver such as qApp-> / ui->button->.
    // The same words inside a comment or a value stay text.
    static const QRegularExpression leadingComment(QStringLiteral(R"(\A(?:\s+|/\*[\s\S]*?\*/)*)"));
    const QString head = text.mid(leadingComment.match(text).capturedEnd());
    static const QRegularExpression call(QStringLiteral(
        R"(\A(?:[A-Za-z_]\w*(?:::\w+)?\s*(?:\([^()]*\)\s*)?(?:->|\.)\s*)*setStyleSheet\s*\()"));
    if (call.match(head).hasMatch())
        issues.append({QStringLiteral("setStyleSheetCall"), QString()});

    // Comments and quoted values are masked in one pass: a "/*" inside a string must not eat the
    // real braces after it, and a brace inside either of them is text, not structure.
    static const QRegularExpression literals(QStringLiteral(
        R"(/\*[\s\S]*?\*/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')"));
    QString scan;
    scan.reserve(text.size());
    int copied = 0;
    for (auto it = literals.globalMatch(text); it.hasNext();) {
        const auto match = it.next();
        scan += text.mid(copied, match.capturedStart() - copied);
        scan += QLatin1Char(' ');
        copied = match.capturedEnd();
    }
    scan += text.mid(copied);
    int depth = 0;
    bool unexpected = false;
    for (const QChar c : scan) {
        if (c == QLatin1Char('{'))
            ++depth;
        else if (c == QLatin1Char('}')) {
            if (depth == 0)
                unexpected = true;
            else
                --depth;
        }
    }
    if (unexpected)
        issues.append({QStringLiteral("unexpectedBrace"), QString()});
    if (depth > 0)
        issues.append({QStringLiteral("unclosedBrace"), QString()});

    static const QRegularExpression urlOpen(QStringLiteral(R"(url\(\s*)"),
                                            QRegularExpression::CaseInsensitiveOption);
    for (int at = 0;;) {
        const auto match = urlOpen.match(scan, at);
        if (!match.hasMatch())
            break;
        int i = match.capturedEnd();
        int level = 1;
        bool closed = false;
        for (; i < scan.size(); ++i) {
            const QChar c = scan.at(i);
            if (c == QLatin1Char('('))
                ++level;
            else if (c == QLatin1Char(')') && --level == 0) {
                closed = true;
                ++i;
                break;
            } else if (c == QLatin1Char('}'))
                break;
        }
        if (!closed) {
            issues.append({QStringLiteral("unclosedUrl"), QString()});
            break;
        }
        at = i;
    }
    return issues;
}

/**
 * Issues of the global style sheet setting, as JSON for the extension (it localizes them).
 * Computed once per process: a resident renderer is keyed on the sheet content, so a changed
 * sheet is a different process, and none of the results depend on per-frame state - resource
 * registration only affects painting, never the parse, so nothing is cached across frames
 * that a resource change could make stale.
 */
static QJsonArray styleSheetDiagnostics(const QString &css, const QString &unreadablePath)
{
    QJsonArray out;
    auto add = [&out](const QString &code, const QString &detail) {
        QJsonObject issue;
        issue[QStringLiteral("code")] = code;
        if (!detail.isEmpty())
            issue[QStringLiteral("detail")] = detail;
        out.append(issue);
    };
    if (!unreadablePath.isEmpty())
        add(QStringLiteral("readFailed"), unreadablePath);
    for (const StyleSheetIssue &issue : styleSheetStructureIssues(css))
        add(issue.code, issue.detail);
    for (const QString &message : probeStyleSheetMessages(css))
        add(QStringLiteral("qtParseError"), message);
    return out;
}

template <typename Layout>
static void applyLayoutNumbers(Layout *layout, const QString &values, void (Layout::*setter)(int, int))
{
    if (values.isEmpty())
        return;
    const QStringList parts = values.split(QLatin1Char(','));
    for (int i = 0; i < parts.size() && i < 1024; ++i) {
        bool valid = false;
        const int value = parts.at(i).toInt(&valid);
        if (valid && value >= 0)
            (layout->*setter)(i, value);
    }
}

static void applyDesignerLayoutSizing(QWidget *root, const QHash<QString, LayoutSizing> &layouts)
{
    if (layouts.isEmpty())
        return;
    // Some QUiLoader builds omit the Designer sizing attributes handled by uic.
    for (auto *layout : root->findChildren<QLayout *>()) {
        const auto sizing = layouts.constFind(layout->objectName());
        if (sizing == layouts.cend())
            continue;
        if (auto *grid = qobject_cast<QGridLayout *>(layout)) {
            applyLayoutNumbers(grid, sizing->rowMinimum, &QGridLayout::setRowMinimumHeight);
            applyLayoutNumbers(grid, sizing->columnMinimum, &QGridLayout::setColumnMinimumWidth);
            applyLayoutNumbers(grid, sizing->rowStretch, &QGridLayout::setRowStretch);
            applyLayoutNumbers(grid, sizing->columnStretch, &QGridLayout::setColumnStretch);
        } else if (auto *box = qobject_cast<QBoxLayout *>(layout)) {
            applyLayoutNumbers(box, sizing->stretch, &QBoxLayout::setStretch);
        }
    }
}

// ---------------------------------------------------------------- widget tree

struct PropertyInfo {
    QMetaProperty property;
    QString name;
    QJsonObject description;
    bool designable;
    QString scope;
    QList<QPair<int, QString>> flags;
};

struct PropertyCache {
    QHash<const QMetaObject *, QVector<PropertyInfo>> classes;
    bool compact = false;
    paletteeditor::PalettePool brushes;
    QJsonArray palettes;
    QHash<qint64, int> paletteKeys;
    int paletteId(const QPalette &palette) {
        const qint64 key = palette.cacheKey();
        const auto found = paletteKeys.constFind(key);
        if (found != paletteKeys.constEnd()) { return found.value(); }
        const int id = palettes.size();
        palettes.append(paletteeditor::paletteMap(palette, brushes));
        paletteKeys.insert(key, id);
        return id;
    }

    QJsonObject schemas() const
    {
        QJsonObject result;
        for (auto it = classes.constBegin(); it != classes.constEnd(); ++it) {
            QJsonArray schema;
            for (const auto &property : it.value()) {
                const int index = property.property.propertyIndex();
                while (schema.size() < index) { schema.append(QJsonValue()); }
                schema.append(property.description);
            }
            result[QString::fromLatin1(it.key()->className())] = schema;
        }
        return result;
    }
};

static QString scopedKey(const QString &scope, const char *name)
{
    if (!name || !*name)
        return QString();
    const QString key = QString::fromLatin1(name);
    return scope.isEmpty() ? key : scope + QLatin1String("::") + key;
}

static QVector<PropertyInfo> describeProperties(const QMetaObject *meta)
{
    QVector<PropertyInfo> properties;
    properties.reserve(meta->propertyCount());
    for (int i = 0; i < meta->propertyCount(); ++i) {
        const QMetaProperty property = meta->property(i);
        if (!property.isReadable())
            continue;

        PropertyInfo info;
        info.property = property;
        info.designable = property.isDesignable();
        info.name = QString::fromLatin1(property.name());
        info.description = QJsonObject{
            {QStringLiteral("t"), QString::fromLatin1(property.typeName())},
            {QStringLiteral("i"), i},
            {QStringLiteral("c"), QString::fromLatin1(property.enclosingMetaObject()->className())}
        };
        // A Q_PROPERTY without WRITE has no setter: QUiLoader drops such a <property> and
        // Designer hides the row (QDesignerPropertySheet filters !writable()). The editor has
        // to know the difference, so the few read-only ones carry "w": false. Q_PROPERTY with
        // MEMBER counts as writable, which isWritable() already reports.
        if (!property.isWritable())
            info.description[QStringLiteral("w")] = false;
        if (property.isEnumType()) {
            const QMetaEnum enumeration = property.enumerator();
            info.scope = QString::fromLatin1(enumeration.scope());
            // Qt 6 can report QFlags<Qt::AlignmentFlag> instead of the Qt::Alignment alias.
            if (property.isFlagType() && info.scope == QLatin1String("Qt")
                && QByteArray(enumeration.name()) == QMetaEnum::fromType<Qt::Alignment>().name()) {
                info.description[QStringLiteral("t")] = QStringLiteral("Qt::Alignment");
            }
            QJsonArray keys;
            QJsonObject enumValues;
            QSet<int> seen;
            for (int k = 0; k < enumeration.keyCount(); ++k) {
                const QString key = scopedKey(info.scope, enumeration.key(k));
                keys.append(key);
                const int bits = enumeration.value(k);
                if (property.isFlagType()) { enumValues[key] = double(quint32(bits)); }
                // aliases with the same value keep the first declared single flag.
                if (property.isFlagType() && bits != 0 && (bits & (bits - 1)) == 0
                    && !seen.contains(bits)) {
                    seen.insert(bits);
                    info.flags.append(qMakePair(bits, key));
                }
            }
            info.description[QStringLiteral("enum")] = keys;
            if (property.isFlagType()) {
                info.description[QStringLiteral("flag")] = true;
                info.description[QStringLiteral("enumValues")] = enumValues;
            }
        }
        properties.append(info);
    }
    return properties;
}

static bool designerPropertyVisible(const PropertyInfo &info, const QWidget *widget, const QWidget *root)
{
    const QString &name = info.name;
    if (name == QLatin1String("flat") && widget->inherits("QCommandLinkButton")) { return false; }
    if ((name == QLatin1String("frameShape") || name == QLatin1String("windowModality"))
        && widget->property(kLineMark).toBool()) {
        return name == QLatin1String("windowModality");
    }
    // Designer exposes window settings on the form itself and enables titles for dock widgets and toolbars.
    if (name == QLatin1String("windowIconText") || name == QLatin1String("windowModified")) { return false; }
    if (name == QLatin1String("windowTitle")) {
        return widget == root || widget->inherits("QDockWidget") || widget->inherits("QToolBar");
    }
    if (name == QLatin1String("windowIcon")) { return widget == root || widget->inherits("QDockWidget"); }
    if (name == QLatin1String("windowModality") || name == QLatin1String("windowOpacity")
        || name == QLatin1String("windowFilePath")) { return widget == root; }
    // Designer supplies its own design-time values for these real properties.
    static const QSet<QString> fakeProperties{
        QStringLiteral("focusPolicy"), QStringLiteral("cursor"), QStringLiteral("toolTip"),
        QStringLiteral("whatsThis"), QStringLiteral("acceptDrops"), QStringLiteral("dragEnabled"),
        QStringLiteral("floatable"), QStringLiteral("nativeMenuBar"),
        QStringLiteral("unifiedTitleAndToolBarOnMac"), QStringLiteral("floating"),
    };
    return (info.designable && info.property.isWritable())
        || info.description.value(QStringLiteral("t")).toString() == QLatin1String("QKeySequence")
        || fakeProperties.contains(name);
}

static void appendHeaderProperties(QJsonObject &props, const QHeaderView *header, const QString &prefix)
{
    if (!header)
        return;
    const auto append = [&](const char *name, const char *type, const QString &value) {
        props[prefix + QLatin1String(name)] = QJsonObject{
            {"t", QLatin1String(type)}, {"v", value}, {"c", QStringLiteral("Header")}, {"designerAttribute", true},
        };
    };
    const auto boolean = [&](const char *name, bool value) {
        append(name, "bool", value ? QStringLiteral("true") : QStringLiteral("false"));
    };
    // QAbstractFormBuilder applies these item-view attributes to the actual header.
    boolean("Visible", !header->isHidden());
    boolean("CascadingSectionResizes", header->cascadingSectionResizes());
    append("MinimumSectionSize", "int", QString::number(header->minimumSectionSize()));
    append("DefaultSectionSize", "int", QString::number(header->defaultSectionSize()));
    boolean("HighlightSections", header->highlightSections());
    boolean("ShowSortIndicator", header->isSortIndicatorShown());
    boolean("StretchLastSection", header->stretchLastSection());
}

static QJsonArray resolvedFontFields(const QFont &font)
{
    uint familyMask = QFont::FamilyResolved;
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
    familyMask |= QFont::FamiliesResolved;
#endif
    const QPair<const char *, uint> fields[] = {
        {"family", familyMask}, {"pointsize", QFont::SizeResolved}, {"bold", QFont::WeightResolved},
        {"italic", QFont::StyleResolved}, {"underline", QFont::UnderlineResolved},
        {"strikeout", QFont::StrikeOutResolved}, {"kerning", QFont::KerningResolved},
        {"stylestrategy", QFont::StyleStrategyResolved},
    };
    const uint mask = fontMask(font);
    QJsonArray names;
    for (const auto &field : fields) {
        if (mask & field.second) { names.append(QString::fromLatin1(field.first)); }
    }
    return names;
}

static QJsonObject rectJson(const QRect &r)
{
    return {{QStringLiteral("x"), r.x()}, {QStringLiteral("y"), r.y()},
            {QStringLiteral("w"), r.width()}, {QStringLiteral("h"), r.height()}};
}

static QJsonObject textAnchor(const QWidget *owner, const QWidget *root, QRect r,
                              const QFont &font, Qt::Alignment align, bool multiline = false,
                              const QString &wrappedText = QString())
{
    if (r.isEmpty())
        return {};
    const QFontMetrics fm(font, owner);
    const bool wrap = !wrappedText.isNull();
    const int textHeight = wrap
        ? qMax(fm.height(), fm.boundingRect(QRect(0, 0, r.width(), 0),
                                          Qt::TextWordWrap, wrappedText).height())
        : fm.height();
    const int height = (multiline && !wrap) ? r.height() : qMin(r.height(), textHeight);
    const int space = r.height() - height;
    const int offset = align.testFlag(Qt::AlignBottom) ? space
        : align.testFlag(Qt::AlignTop) ? 0 : (space + 1) / 2;
    r.translate(owner->mapTo(root, QPoint(0, offset)));
    r.setHeight(height);
    QJsonObject out = rectJson(r);
    const QFontInfo info(font);
    out[QStringLiteral("fontFamily")] = info.family();
    out[QStringLiteral("fontPx")] = info.pixelSize();
    out[QStringLiteral("lineHeight")] = fm.lineSpacing();
    out[QStringLiteral("ascent")] = fm.ascent();
    out[QStringLiteral("bold")] = font.bold();
    out[QStringLiteral("italic")] = font.italic();
    out[QStringLiteral("align")] = align.testFlag(Qt::AlignHCenter) ? QStringLiteral("center")
        : align.testFlag(Qt::AlignRight) ? QStringLiteral("right") : QStringLiteral("left");
    out[QStringLiteral("rtl")] = owner->layoutDirection() == Qt::RightToLeft;
    if (multiline || textHeight > fm.height())
        out[QStringLiteral("multiline")] = true;
    return out;
}

static QFont commandLinkFont(const QCommandLinkButton *button, bool title)
{
    const QFont base = button->font();
    QFont styleFont = base;
    const auto *style = button->style();
    const bool vista = style->inherits("QWindowsVistaStyle")
        && style->pixelMetric(QStyle::PM_ButtonShiftHorizontal) == 0;
    styleFont.setPointSizeF(title && vista ? 12.0 : 9.0);
    if (title && !vista)
        styleFont.setBold(true);
    QFont resolved = base.resolve(styleFont);
    setFontMask(resolved, fontMask(styleFont));
    return resolved;
}

static QJsonObject resolvedFont(const QFont &font)
{
    const QFontInfo info(font);
    return {
        {QStringLiteral("family"), info.family()},
        {QStringLiteral("pointSize"), info.pointSizeF()},
        {QStringLiteral("pixelSize"), info.pixelSize()},
        {QStringLiteral("bold"), info.bold()},
    };
}

static QJsonObject widgetTextAnchor(QWidget *w, QWidget *root)
{
    QStyle *style = w->style();
    const QFont font = w->font();
    QRect rect = w->contentsRect();
    if (auto *box = qobject_cast<QGroupBox *>(w)) {
        QStyleOptionGroupBox opt;
        opt.initFrom(box);
        opt.text = box->title().isEmpty() ? QStringLiteral(" ") : box->title();
        opt.textAlignment = box->alignment();
        opt.lineWidth = 1;
        opt.subControls = QStyle::SC_GroupBoxLabel | QStyle::SC_GroupBoxFrame;
        if (box->isFlat())
            opt.features = QStyleOptionFrame::Flat;
        if (box->isCheckable()) {
            opt.subControls |= QStyle::SC_GroupBoxCheckBox;
            opt.state |= box->isChecked() ? QStyle::State_On : QStyle::State_Off;
        }
        rect = style->subControlRect(QStyle::CC_GroupBox, &opt, QStyle::SC_GroupBoxLabel, box);
        // Qt already placed the label according to the group box alignment.
        return textAnchor(box, root, rect, font, Qt::AlignLeft | Qt::AlignVCenter);
    }
    if (auto *label = qobject_cast<QLabel *>(w)) {
        const auto align = QStyle::visualAlignment(label->layoutDirection(), label->alignment());
        const int margin = label->margin();
        rect.adjust(margin, margin, -margin, -margin);
        int indent = label->indent();
        if (indent < 0)
            indent = label->frameWidth() ? qMax(0, label->fontMetrics().horizontalAdvance(QLatin1Char('x')) / 2 - margin) : 0;
        rect.adjust(align.testFlag(Qt::AlignLeft) ? indent : 0, align.testFlag(Qt::AlignTop) ? indent : 0,
                    align.testFlag(Qt::AlignRight) ? -indent : 0, align.testFlag(Qt::AlignBottom) ? -indent : 0);
        if (label->wordWrap() || label->text().contains(QLatin1Char('\n')))
            return textAnchor(label, root, rect, font, align, false, label->text());
        return textAnchor(label, root, rect, font, align);
    }

    QLineEdit *line = qobject_cast<QLineEdit *>(w);
    QString prefix, suffix;
    if (auto *spin = qobject_cast<QAbstractSpinBox *>(w)) {
        line = spin->findChild<QLineEdit *>(QString(), Qt::FindDirectChildrenOnly);
        if (auto *integer = qobject_cast<QSpinBox *>(spin)) {
            prefix = integer->prefix();
            suffix = integer->suffix();
        } else if (auto *decimal = qobject_cast<QDoubleSpinBox *>(spin)) {
            prefix = decimal->prefix();
            suffix = decimal->suffix();
        }
    }
    if (line) {
        QStyleOptionFrame opt;
        opt.initFrom(line);
        opt.lineWidth = line->hasFrame() ? line->style()->pixelMetric(QStyle::PM_DefaultFrameWidth, &opt, line) : 0;
        rect = line->style()->subElementRect(QStyle::SE_LineEditContents, &opt, line);
        rect = rect.marginsRemoved(line->textMargins()).adjusted(2, 1, -2, -1);
        for (auto *button : line->findChildren<QToolButton *>(QString(), Qt::FindDirectChildrenOnly)) {
            if (!button->isVisible())
                continue;
            if (button->geometry().center().x() < rect.center().x())
                rect.setLeft(qMax(rect.left(), button->geometry().right() + 2));
            else
                rect.setRight(qMin(rect.right(), button->geometry().left() - 2));
        }
        if (line->layoutDirection() == Qt::RightToLeft)
            prefix.swap(suffix);
        rect.adjust(line->fontMetrics().horizontalAdvance(prefix), 0,
                    -line->fontMetrics().horizontalAdvance(suffix), 0);
        return textAnchor(line, root, rect, line->font(),
                          QStyle::visualAlignment(line->layoutDirection(), line->alignment()));
    }
    if (auto *edit = qobject_cast<QTextEdit *>(w)) {
        auto *viewport = edit->viewport();
        const int margin = qRound(edit->document()->documentMargin());
        rect = viewport->rect().adjusted(margin, margin, -margin, -margin);
        const auto align = QStyle::visualAlignment(edit->layoutDirection(), edit->alignment());
        return textAnchor(viewport, root, rect, edit->document()->defaultFont(), align | Qt::AlignTop, true);
    }
    if (auto *edit = qobject_cast<QPlainTextEdit *>(w)) {
        auto *viewport = edit->viewport();
        const int margin = qRound(edit->document()->documentMargin());
        rect = viewport->rect().adjusted(margin, margin, -margin, -margin);
        return textAnchor(viewport, root, rect, edit->document()->defaultFont(), Qt::AlignLeft | Qt::AlignTop, true);
    }
    if (auto *progress = qobject_cast<QProgressBar *>(w)) {
        if (!progress->isTextVisible())
            return {};
        QStyleOptionProgressBar opt;
        opt.initFrom(progress);
        opt.minimum = progress->minimum();
        opt.maximum = progress->maximum();
        opt.progress = progress->value();
        opt.text = progress->text();
        opt.textVisible = true;
        opt.textAlignment = progress->alignment();
        opt.invertedAppearance = progress->invertedAppearance();
        opt.bottomToTop = progress->textDirection() == QProgressBar::BottomToTop;
        const bool horizontal = progress->orientation() == Qt::Horizontal;
        if (horizontal)
            opt.state |= QStyle::State_Horizontal;
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
        opt.orientation = progress->orientation();
#endif
        rect = style->subElementRect(QStyle::SE_ProgressBarLabel, &opt, progress);
        if (!horizontal)
            rect = QRect(rect.center().x() - rect.height() / 2, rect.center().y() - rect.width() / 2,
                         rect.height(), rect.width());
        auto anchor = textAnchor(progress, root, rect, font, Qt::AlignCenter);
        if (!horizontal && !anchor.isEmpty())
            anchor[QStringLiteral("rotation")] = opt.bottomToTop ? -90 : 90;
        return anchor;
    }
    if (auto *button = qobject_cast<QAbstractButton *>(w)) {
        QStyleOptionButton opt;
        opt.initFrom(button);
        opt.text = button->text();
        opt.icon = button->icon();
        opt.iconSize = button->iconSize();
        const auto icon = opt.icon.actualSize(opt.iconSize);
        const bool rtl = button->layoutDirection() == Qt::RightToLeft;
        Qt::Alignment align = Qt::AlignCenter;
        const int gutter = icon.isEmpty() ? 0 : icon.width() + 4;
        if (qobject_cast<QCheckBox *>(button) || qobject_cast<QRadioButton *>(button)) {
            const auto element = qobject_cast<QCheckBox *>(button) ? QStyle::SE_CheckBoxContents
                : QStyle::SE_RadioButtonContents;
            rect = style->subElementRect(element, &opt, button);
            rect.adjust(rtl ? 0 : gutter, 0, rtl ? -gutter : 0, 0);
            align = (rtl ? Qt::AlignRight : Qt::AlignLeft) | Qt::AlignVCenter;
        } else if (auto *link = qobject_cast<QCommandLinkButton *>(button)) {
            const QFont titleFont = commandLinkFont(link, true);
            const QSize actualIcon = link->icon().actualSize(link->iconSize());
            const int leading = 13 + actualIcon.width();
            const int top = 10 + (link->description().isEmpty()
                ? qMax(0, (actualIcon.height() - QFontMetrics(titleFont, link).height()) / 2) : 0);
            rect.adjust(rtl ? 4 : leading, top, rtl ? -leading : -4, 0);
            return textAnchor(link, root, rect, titleFont, (rtl ? Qt::AlignRight : Qt::AlignLeft) | Qt::AlignTop);
        } else if (auto *push = qobject_cast<QPushButton *>(button)) {
            if (push->isDefault())
                opt.features |= QStyleOptionButton::DefaultButton;
            if (push->isFlat())
                opt.features |= QStyleOptionButton::Flat;
            if (push->menu())
                opt.features |= QStyleOptionButton::HasMenu;
            rect = style->subElementRect(QStyle::SE_PushButtonContents, &opt, push);
            rect.adjust(rtl ? 0 : gutter, 0, rtl ? -gutter : 0, 0);
        } else if (auto *tool = qobject_cast<QToolButton *>(button)) {
            if (!icon.isEmpty() && tool->toolButtonStyle() == Qt::ToolButtonTextBesideIcon)
                rect.adjust(rtl ? 0 : gutter, 0, rtl ? -gutter : 0, 0);
            else if (!icon.isEmpty() && tool->toolButtonStyle() == Qt::ToolButtonTextUnderIcon)
                rect.adjust(0, icon.height() + 4, 0, 0);
        }
        return textAnchor(button, root, rect, font, align);
    }
    return {};
}

static void appendSpacerRects(QLayout *layout, QJsonObject &out, const QPoint &origin)
{
    QJsonArray rects;
    for (int i = 0; i < layout->count(); ++i) {
        QLayoutItem *item = layout->itemAt(i);
        if (item && item->spacerItem())
            rects.append(rectJson(item->geometry().translated(origin)));
        else if (item && item->layout())
            appendSpacerRects(item->layout(), out, origin);
    }
    if (!rects.isEmpty())
        out[layout->objectName()] = rects;
}

static QStyleOptionSlider scrollBarStyleOption(QScrollBar *bar)
{
    QStyleOptionSlider option;
    option.initFrom(bar);
    option.subControls = QStyle::SC_All;
    option.orientation = bar->orientation();
    if (option.orientation == Qt::Horizontal)
        option.state |= QStyle::State_Horizontal;
    option.minimum = bar->minimum();
    option.maximum = bar->maximum();
    option.sliderPosition = bar->sliderPosition();
    option.sliderValue = bar->value();
    option.singleStep = bar->singleStep();
    option.pageStep = bar->pageStep();
    option.upsideDown = bar->invertedAppearance();
    return option;
}

static QJsonArray scrollBarHoverFrames(QScrollBar *bar, int &pixelBudget)
{
    const qreal dpr = bar->devicePixelRatioF();
    const QSize pixels(qRound(bar->width() * dpr), qRound(bar->height() * dpr));
    const qint64 cost = qint64(pixels.width()) * pixels.height() * 5;
    if (pixels.isEmpty() || cost > pixelBudget || !bar->isEnabled())
        return {};
    pixelBudget -= int(cost);
    const auto option = scrollBarStyleOption(bar);
    const auto *style = bar->style();
    const QStyle::SubControl parts[] = {
        QStyle::SC_ScrollBarSubLine, QStyle::SC_ScrollBarAddLine, QStyle::SC_ScrollBarSlider,
        QStyle::SC_ScrollBarSubPage, QStyle::SC_ScrollBarAddPage,
    };
    // Let the real widget resolve the hovered subcontrol and paint it using its style.
    const bool wasUnderMouse = bar->underMouse();
#ifdef Q_OS_WIN
    // Qt's Windows style uses this flag when painting a transition's final state.
    // Capture that state immediately instead of saving the first animation frame.
    const QVariant previousAnimationMode = bar->property("_q_no_animation");
    bar->setProperty("_q_no_animation", true);
#endif
    bar->setAttribute(Qt::WA_UnderMouse, true);
    QPoint previous(-1, -1);
    QJsonArray frames;
    for (const auto part : parts) {
        const QRect area = style->subControlRect(QStyle::CC_ScrollBar, &option, part, bar).intersected(bar->rect());
        if (area.isEmpty())
            continue;
        const QPoint point = area.center();
        QHoverEvent move(QEvent::HoverMove, point, previous);
        QCoreApplication::sendEvent(bar, &move);
        previous = point;
        QJsonObject frame = rectJson(area);
        frame[QStringLiteral("png")] = encodePng(bar->grab());
        frames.append(frame);
    }
    bar->setAttribute(Qt::WA_UnderMouse, wasUnderMouse);
    QHoverEvent leave(QEvent::HoverLeave, QPoint(-1, -1), previous);
    QCoreApplication::sendEvent(bar, &leave);
#ifdef Q_OS_WIN
    bar->setProperty("_q_no_animation", previousAnimationMode);
#endif
    return frames;
}

static QJsonObject widgetProperties(QWidget *w, QWidget *root, PropertyCache &cache)
{
    // Reuse the field types and enum lists per class, but read the real value for every instance.
    QJsonObject props;
    const QMetaObject *meta = w->metaObject();
    auto properties = cache.classes.constFind(meta);
    if (properties == cache.classes.constEnd())
        properties = cache.classes.insert(meta, describeProperties(meta));
    for (const PropertyInfo &info : properties.value()) {
        const bool visible = designerPropertyVisible(info, w, root);
        // The Designer iterates all meta-properties. A hidden redeclaration must not
        // erase a visible base-class entry (for example QPushButton::flat).
        if (!visible) {
            const auto previous = props.constFind(info.name);
            if (previous != props.constEnd() && previous.value().toObject()
                .value(QStringLiteral("designerVisible")).toBool(true)) { continue; }
        }
        QVariant value = info.property.read(w);
        if (info.name == QLatin1String("styleSheet")) {
            const QVariant authored = w->property(kAuthoredStyleSheet);
            if (authored.isValid()) { value = authored; }
        }
        if (info.name == QLatin1String("autoFillBackground") && w->property(kDesignerTabPage).toBool()) {
            value = false;
        }
        QJsonObject entry = cache.compact
            ? QJsonObject{{QStringLiteral("i"), info.property.propertyIndex()}} : info.description;
        if (!visible) { entry[QStringLiteral("designerVisible")] = false; }
        if (visible) {
            bool enabled = true;
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
            if (info.designable && !info.property.isDesignable(w)) { enabled = false; }
#endif
            if (info.name == QLatin1String("checked") && w->metaObject()->indexOfProperty("checkable") >= 0
                && !w->property("checkable").toBool()) { enabled = false; }
            if (!enabled) { entry[QStringLiteral("designerEnabled")] = false; }
        }
        if (info.name == QLatin1String("font")) {
            entry[QStringLiteral("resolvedFields")] = resolvedFontFields(value.value<QFont>());
        }
        if (info.property.isFlagType()) {
            QStringList keys;
            const int bits = value.toInt();
            entry[QStringLiteral("flagBits")] = double(quint32(bits));
            for (const auto &flag : info.flags) {
                if ((bits & flag.first) == flag.first)
                    keys.append(flag.second);
            }
            entry[QStringLiteral("v")] = keys.join(QLatin1Char('|'));
        } else if (info.property.isEnumType()) {
            entry[QStringLiteral("v")] = scopedKey(info.scope, info.property.enumerator().valueToKey(value.toInt()));
        } else {
            entry[QStringLiteral("v")] = variantToString(value, info.property);
            const QJsonObject parts = compoundValues(value);
            if (!parts.isEmpty())
                entry[QStringLiteral("parts")] = parts;
        }
        if (visible && value.type() == QVariant::Palette) {
            entry[QStringLiteral("paletteId")] = cache.paletteId(value.value<QPalette>());
            const QWidget *parent = w->parentWidget();
            entry[QStringLiteral("superPaletteId")] = cache.paletteId(w->isWindow() || !parent
                ? QApplication::palette(w) : parent->palette());
        }
        props[info.name] = entry;
    }
    if (auto *tree = qobject_cast<QTreeView *>(w)) {
        appendHeaderProperties(props, tree->header(), QStringLiteral("header"));
    } else if (auto *table = qobject_cast<QTableView *>(w)) {
        appendHeaderProperties(props, table->horizontalHeader(), QStringLiteral("horizontalHeader"));
        appendHeaderProperties(props, table->verticalHeader(), QStringLiteral("verticalHeader"));
    }
    if (auto *label = qobject_cast<QLabel *>(w)) {
        props[QStringLiteral("buddy")] = QJsonObject{
            {"t", QStringLiteral("QByteArray")}, {"c", QStringLiteral("QLabel")},
            {"v", label->buddy() ? label->buddy()->objectName() : QString()},
        };
    }
    if (auto *toolbox = qobject_cast<QToolBox *>(w)) {
        if (toolbox->layout()) {
            props[QStringLiteral("tabSpacing")] = QJsonObject{
                {"t", QStringLiteral("int")}, {"c", QStringLiteral("QToolBox")},
                {"v", QString::number(toolbox->layout()->spacing())},
            };
        }
    }
    if (auto *dock = qobject_cast<QDockWidget *>(w)) {
        const auto *main = qobject_cast<QMainWindow *>(dock->parentWidget());
        const auto area = main ? main->dockWidgetArea(dock) : Qt::NoDockWidgetArea;
        props[QStringLiteral("docked")] = QJsonObject{
            {"t", QStringLiteral("bool")}, {"c", QStringLiteral("QDockWidget")},
            {"v", area == Qt::NoDockWidgetArea ? QStringLiteral("false") : QStringLiteral("true")}, {"designerEnabled", false},
        };
        props[QStringLiteral("dockWidgetArea")] = QJsonObject{
            {"t", QStringLiteral("int")}, {"c", QStringLiteral("QDockWidget")}, {"designerAttribute", true},
            {"v", QString::number(area)}, {"designerEnabled", main != nullptr},
            {"enum", QJsonArray{QStringLiteral("1"), QStringLiteral("2"), QStringLiteral("4"), QStringLiteral("8")}},
        };
    }
    return props;
}

static QJsonObject dumpWidget(QWidget *w, QWidget *root, PropertyCache &cache, int &hoverPixelBudget,
                              const QSet<QWidget *> &declaredWidgets)
{
    QJsonObject o;
    o[QStringLiteral("name")] = w->objectName();
    o[QStringLiteral("class")] = QString::fromLatin1(w->metaObject()->className());
    if (w == root) { o[QStringLiteral("designerRoot")] = true; }

    const QString declared = w->property(kUnknownMark).toString();
    if (!declared.isEmpty())
        o[QStringLiteral("declaredClass")] = declared;

    const QPoint pos = w->mapTo(root, QPoint(0, 0));
    QJsonObject g;
    g[QStringLiteral("x")] = pos.x();
    g[QStringLiteral("y")] = pos.y();
    g[QStringLiteral("w")] = w->width();
    g[QStringLiteral("h")] = w->height();
    o[QStringLiteral("geometry")] = g;
    if (auto *layout = w->layout()) {
        o[QStringLiteral("layoutRect")] = rectJson(layout->geometry());
        o[QStringLiteral("layoutContentsRect")] = rectJson(layout->contentsRect());
        const QMargins margins = layout->contentsMargins();
        QJsonObject values{
            {QStringLiteral("leftMargin"), margins.left()}, {QStringLiteral("topMargin"), margins.top()},
            {QStringLiteral("rightMargin"), margins.right()}, {QStringLiteral("bottomMargin"), margins.bottom()},
            {QStringLiteral("spacing"), layout->spacing()},
        };
        if (auto *grid = qobject_cast<QGridLayout *>(layout)) {
            values[QStringLiteral("horizontalSpacing")] = grid->horizontalSpacing();
            values[QStringLiteral("verticalSpacing")] = grid->verticalSpacing();
            // Cell positions are layout-local; export only the two sets of track edges.
            QJsonArray rows;
            QJsonArray columns;
            for (int row = 0; row < qMin(grid->rowCount(), 1024); ++row) {
                const QRect cell = grid->cellRect(row, 0);
                rows.append(QJsonArray{cell.y() + pos.y(), cell.height()});
            }
            for (int column = 0; column < qMin(grid->columnCount(), 1024); ++column) {
                const QRect cell = grid->cellRect(0, column);
                columns.append(QJsonArray{cell.x() + pos.x(), cell.width()});
            }
            o[QStringLiteral("layoutTracks")] = QJsonObject{
                {QStringLiteral("rows"), rows}, {QStringLiteral("columns"), columns},
            };
        } else if (auto *form = qobject_cast<QFormLayout *>(layout)) {
            values[QStringLiteral("horizontalSpacing")] = form->horizontalSpacing();
            values[QStringLiteral("verticalSpacing")] = form->verticalSpacing();
            values[QStringLiteral("fieldGrowthPolicy")] = scopedKey(QStringLiteral("QFormLayout"),
                QMetaEnum::fromType<QFormLayout::FieldGrowthPolicy>().valueToKey(form->fieldGrowthPolicy()));
            values[QStringLiteral("rowWrapPolicy")] = scopedKey(QStringLiteral("QFormLayout"),
                QMetaEnum::fromType<QFormLayout::RowWrapPolicy>().valueToKey(form->rowWrapPolicy()));
            const auto alignment = [](Qt::Alignment value) {
                const auto keys = QMetaEnum::fromType<Qt::Alignment>().valueToKeys(int(value)).split('|');
                QStringList result;
                for (const QByteArray &key : keys) {
                    if (!key.isEmpty())
                        result << scopedKey(QStringLiteral("Qt"), key.constData());
                }
                return result.join(QLatin1Char('|'));
            };
            values[QStringLiteral("formAlignment")] = alignment(form->formAlignment());
            values[QStringLiteral("labelAlignment")] = alignment(form->labelAlignment());
        }
        o[QStringLiteral("layoutValues")] = values;
        QJsonArray items;
        for (int i = 0; i < layout->count(); ++i) {
            if (QLayoutItem *item = layout->itemAt(i))
                items.append(rectJson(item->geometry().translated(pos)));
        }
        o[QStringLiteral("layoutItemRects")] = items;
        QJsonObject spacers;
        appendSpacerRects(layout, spacers, pos);
        if (!spacers.isEmpty())
            o[QStringLiteral("spacerRects")] = spacers;
    }

    // Children of a page container (QStackedWidget / QToolBox): remember which page they are on.
    // The "nth QObject child" is not the page number: QUiLoader creates the objects in a
    // different order than insertWidget. QStackedLayout also raises the current page
    // when switching, moving it to the end of children(). A wrong page number jumps to
    // another page on selection.
    if (QWidget *pw = w->parentWidget()) {
        int pageIdx = -1;
        if (auto *stack = qobject_cast<QStackedWidget *>(pw))
            pageIdx = stack->indexOf(w);
        else if (auto *toolbox = qobject_cast<QToolBox *>(pw))
            pageIdx = toolbox->indexOf(w);
        if (pageIdx >= 0)
            o[QStringLiteral("page")] = pageIdx;
    }

    // Whether the widget is really on screen in this frame. Widgets on a hidden page of a
    // QTabWidget/QStackedWidget/QToolBox have exactly the same geometry as the current page,
    // so giving them a hotspot makes a click on the visible widget hit the hidden one above.
    o[QStringLiteral("visible")] = w->isVisible();

    const QSize hint = w->sizeHint();
    QJsonObject h;
    h[QStringLiteral("w")] = hint.width();
    h[QStringLiteral("h")] = hint.height();
    o[QStringLiteral("sizeHint")] = h;

    const bool declaredWidget = declaredWidgets.contains(w);
    o[QStringLiteral("properties")] = declaredWidget ? widgetProperties(w, root, cache) : QJsonObject();
    if (auto *mdi = declaredWidget ? qobject_cast<QMdiArea *>(w) : nullptr) {
        auto *active = mdi->currentSubWindow();
        if (!active && !mdi->subWindowList().isEmpty()) { active = mdi->subWindowList().last(); }
        const auto *current = active ? active->widget() : nullptr;
        o[QStringLiteral("activeSubWindow")] = current ? current->objectName() : QString();
    }
    if (declaredWidget && w->isVisible()) {
        const auto editor = widgetTextAnchor(w, root);
        if (!editor.isEmpty())
            o[QStringLiteral("textAnchor")] = editor;
        if (const auto *link = qobject_cast<QCommandLinkButton *>(w)) {
            QJsonObject fonts{{QStringLiteral("title"), resolvedFont(commandLinkFont(link, true))}};
            if (!link->description().isEmpty())
                fonts[QStringLiteral("description")] = resolvedFont(commandLinkFont(link, false));
            o[QStringLiteral("renderedFonts")] = fonts;
        }
        if (auto *bar = qobject_cast<QScrollBar *>(w)) {
            const auto frames = scrollBarHoverFrames(bar, hoverPixelBudget);
            if (!frames.isEmpty())
                o[QStringLiteral("hoverFrames")] = frames;
        }
    }


    // Keep the clickable header separate from its actual label area.
    QJsonArray headers;
    if (auto *tabWidget = qobject_cast<QTabWidget *>(w)) {
        auto *bar = tabWidget->tabBar();
        for (int i = 0; i < bar->count(); ++i) {
            const QRect r = bar->tabRect(i);
            if (r.isEmpty())
                continue;
            const auto origin = bar->mapTo(root, QPoint());
            auto header = rectJson(r.translated(origin));
            header[QStringLiteral("i")] = i;
            header[QStringLiteral("text")] = bar->tabText(i);
            QStyleOptionTab opt;
            opt.initFrom(bar);
            opt.rect = r;
            opt.shape = bar->shape();
            opt.text = bar->tabText(i);
            opt.icon = bar->tabIcon(i);
            opt.iconSize = bar->iconSize();
            opt.position = bar->count() == 1 ? QStyleOptionTab::OnlyOneTab
                : i == 0 ? QStyleOptionTab::Beginning
                : i == bar->count() - 1 ? QStyleOptionTab::End : QStyleOptionTab::Middle;
            if (auto *button = bar->tabButton(i, QTabBar::LeftSide))
                opt.leftButtonSize = button->size();
            if (auto *button = bar->tabButton(i, QTabBar::RightSide))
                opt.rightButtonSize = button->size();
            if (i == bar->currentIndex())
                opt.state |= QStyle::State_Selected;
            if (!bar->isTabEnabled(i))
                opt.state &= ~QStyle::State_Enabled;

            auto label = bar->style()->subElementRect(QStyle::SE_TabBarTabText, &opt, bar);
            const bool west = tabWidget->tabPosition() == QTabWidget::West;
            const bool vertical = west || tabWidget->tabPosition() == QTabWidget::East;
            if (vertical)
                label = QRect(r.center().x() - r.height() / 2, r.center().y() - r.width() / 2,
                              r.height(), r.width());
            auto editor = textAnchor(bar, root, label, bar->font(), Qt::AlignCenter);
            if (vertical)
                editor[QStringLiteral("rotation")] = west ? -90 : 90;
            if (!editor.isEmpty())
                header[QStringLiteral("textAnchor")] = editor;
            headers.append(header);
        }
    } else if (auto *toolbox = qobject_cast<QToolBox *>(w)) {
        int i = 0;
        auto *layout = toolbox->layout();
        for (int item = 0; layout && item < layout->count() && i < toolbox->count(); ++item) {
            auto *button = qobject_cast<QAbstractButton *>(layout->itemAt(item)->widget());
            if (!button)
                continue;
            auto header = rectJson(button->rect().translated(button->mapTo(root, QPoint())));
            header[QStringLiteral("i")] = i;
            header[QStringLiteral("text")] = toolbox->itemText(i);
            QStyleOptionToolBox opt;
            opt.initFrom(button);
            opt.text = button->text();
            opt.icon = button->icon();
            if (i == toolbox->currentIndex())
                opt.state |= QStyle::State_Selected;
            const bool rtl = button->layoutDirection() == Qt::RightToLeft;
            auto label = button->style()->subElementRect(QStyle::SE_ToolBoxTabContents, &opt, button);
            const int iconGap = opt.icon.isNull() ? 0 : button->iconSize().width() + 4;
            label.adjust(rtl ? 0 : iconGap, 0, rtl ? -iconGap : 0, 0);
            const auto editor = textAnchor(button, root, label, button->font(),
                                           (rtl ? Qt::AlignRight : Qt::AlignLeft) | Qt::AlignVCenter);
            if (!editor.isEmpty())
                header[QStringLiteral("textAnchor")] = editor;
            headers.append(header);
            ++i;
        }
    }
    if (!headers.isEmpty())
        o[QStringLiteral("tabs")] = headers;

    // Keep page metadata even when the container is empty so it can accept new pages.
    int pageCount = -1;
    int pageIndex = -1;
    if (auto *tabs = qobject_cast<QTabWidget *>(w)) {
        pageCount = tabs->count();
        pageIndex = tabs->currentIndex();
    } else if (auto *stack = qobject_cast<QStackedWidget *>(w)) {
        pageCount = stack->count();
        pageIndex = stack->currentIndex();
    } else if (auto *toolbox = qobject_cast<QToolBox *>(w)) {
        pageCount = toolbox->count();
        pageIndex = toolbox->currentIndex();
    }
    if (pageCount >= 0) {
        QJsonObject pages;
        pages[QStringLiteral("count")] = pageCount;
        pages[QStringLiteral("index")] = pageIndex;
        if (declaredWidget && pageCount > 1 && w->isVisible() && !qobject_cast<QTabWidget *>(w)) {
            pages[QStringLiteral("previousArrow")] = pageArrow(w, Qt::LeftArrow, pageIndex > 0);
            pages[QStringLiteral("nextArrow")] = pageArrow(w, Qt::RightArrow, pageIndex + 1 < pageCount);
        }
        o[QStringLiteral("pages")] = pages;
    }

    // The child order must be stable: QStackedLayout calls raise() on the current page when
    // switching, and raise() moves that QObject child to the end of children() - so the "nth
    // child" changes with every page switch. The client identifies widgets by their path (a
    // list of child indices), so a changed order makes selection and dragging hit the wrong
    // widget and computes the wrong page number. Page containers are emitted in real page order.
    QList<QWidget *> kidList;
    const QObjectList children = w->children();
    for (QObject *c : children) {
        if (QWidget *cw = qobject_cast<QWidget *>(c)) {
            if (cw->parentWidget() == w)
                kidList.append(cw);
        }
    }
    QStackedWidget *asStack = qobject_cast<QStackedWidget *>(w);
    QToolBox *asToolbox = qobject_cast<QToolBox *>(w);
    if (asStack || asToolbox) {
        std::stable_sort(kidList.begin(), kidList.end(),
                         [asStack, asToolbox](QWidget *a, QWidget *b) {
                             int ia = asStack ? asStack->indexOf(a) : asToolbox->indexOf(a);
                             int ib = asStack ? asStack->indexOf(b) : asToolbox->indexOf(b);
                             // no page number means an internal widget (QToolBox page buttons), keep it last
                             if (ia < 0)
                                 ia = std::numeric_limits<int>::max();
                             if (ib < 0)
                                 ib = std::numeric_limits<int>::max();
                             return ia < ib;
                         });
    }

    QJsonArray kids;
    for (QWidget *cw : kidList)
        kids.append(dumpWidget(cw, root, cache, hoverPixelBudget, declaredWidgets));
    if (!kids.isEmpty())
        o[QStringLiteral("children")] = kids;
    return o;
}

// ------------------------------------------------------------ applying overrides

// overrides format: {"<objectName>": {"<prop>": <json value>}, ...}
static int applyOverrides(QWidget *root, const QJsonObject &ov)
{
    int applied = 0;
    for (auto it = ov.begin(); it != ov.end(); ++it) {
        QWidget *w = root->findChild<QWidget *>(it.key());
        if (!w)
            continue;
        const QJsonObject props = it.value().toObject();
        for (auto pit = props.begin(); pit != props.end(); ++pit) {
            if (pit.key() == QLatin1String("paletteFootprint"))
                continue; // measured after the widget has been polished
            const QByteArray name = pit.key().toLatin1();
            QVariant cur = w->property(name.constData());
            // live drag preview: geometry arrives as [x, y, w, h] and is applied with setGeometry
            if (pit.key() == QLatin1String("geometry")) {
                const QJsonArray box = pit.value().toArray();
                if (box.size() == 4) {
                    w->setGeometry(box.at(0).toInt(), box.at(1).toInt(),
                                   box.at(2).toInt(), box.at(3).toInt());
                    ++applied;
                }
                continue;
            }
            QVariant next = pit.value().toVariant();
            if (cur.type() == QVariant::Bool)
                next = QVariant(pit.value().toBool());
            else if (cur.type() == QVariant::Int)
                next = QVariant(pit.value().toInt());
            else if (cur.type() == QVariant::Double)
                next = QVariant(pit.value().toDouble());
            else if (cur.type() == QVariant::String)
                next = QVariant(pit.value().toString());
            if (w->setProperty(name.constData(), next))
                ++applied;
        }
    }
    return applied;
}

// ---------------------------------------------------------------------- main

int main(int argc, char **argv)
{
    // Runs without a display. The offscreen plugin has no font backend on Windows, so previews
    // came out without any text there, and the minimal plugin renders text but paints several
    // controls with a black palette. The windows plugin draws both correctly and needs no
    // visible window for QWidget::grab().
    if (qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM")) {
#ifdef Q_OS_WIN
        qputenv("QT_QPA_PLATFORM", "windows");
#else
        qputenv("QT_QPA_PLATFORM", "offscreen");
#endif
    }

    // Match Designer's high-DPI setup and let the Qt platform plugin choose font metrics.
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
    QApplication::setAttribute(Qt::AA_EnableHighDpiScaling);
    QApplication::setAttribute(Qt::AA_UseHighDpiPixmaps);
#endif

    QApplication app(argc, argv);
    if (QCoreApplication::arguments().contains(QStringLiteral("--property-catalogs"))) {
        QJsonObject catalogs;
        catalogs[QStringLiteral("locales")] = qtui::localeCatalog();
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
        catalogs[QStringLiteral("fonts")] = QJsonArray::fromStringList(QFontDatabase().families());
#else
        catalogs[QStringLiteral("fonts")] = QJsonArray::fromStringList(QFontDatabase::families());
#endif
        const QByteArray bytes = QJsonDocument(catalogs).toJson(QJsonDocument::Compact);
        std::fwrite(bytes.constData(), 1, size_t(bytes.size()), stdout);
        return 0;
    }

#if defined(Q_OS_WIN) && QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
    // Qt 5 caches Windows theme handles opened for the first native window. Keep
    // that window and the render targets on the same screen so a theme opened at
    // one DPI is never painted into a widget backing store at another DPI.
    QWindow themeWindow;
    if (QGuiApplication::platformName() == QLatin1String("windows")) {
        if (QScreen *screen = QGuiApplication::primaryScreen()) {
            themeWindow.setScreen(screen);
            themeWindow.setGeometry(QRect(screen->geometry().topLeft(), QSize(1, 1)));
            themeWindow.create();
        }
    }
#endif

    QString uiPath, uiDir, pngPath, overridesPath;
    QString styleName, qssPath, fontSpec, paletteFrom;
    bool serverMode = false;
    bool spriteOnly = false;
    bool compactProperties = false;
    bool withTree = true;
    QStringList rccPaths, dragWidgets;
    const QStringList args = QCoreApplication::arguments();
    for (int i = 1; i < args.size(); ++i) {
        const QString &a = args.at(i);
        if (a == QLatin1String("--ui") && i + 1 < args.size())
            uiPath = args.at(++i);
        else if (a == QLatin1String("--ui-dir") && i + 1 < args.size())
            uiDir = args.at(++i);
        else if (a == QLatin1String("--png") && i + 1 < args.size())
            pngPath = args.at(++i);
        else if (a == QLatin1String("--rcc") && i + 1 < args.size())
            rccPaths << args.at(++i);
        else if (a == QLatin1String("--overrides") && i + 1 < args.size())
            overridesPath = args.at(++i);
        else if (a == QLatin1String("--style") && i + 1 < args.size())
            styleName = args.at(++i);
        else if (a == QLatin1String("--qss") && i + 1 < args.size())
            qssPath = args.at(++i);
        else if (a == QLatin1String("--font") && i + 1 < args.size())
            fontSpec = args.at(++i);
        else if (a == QLatin1String("--palette-from") && i + 1 < args.size())
            paletteFrom = args.at(++i);
        else if (a == QLatin1String("--drag-widget") && i + 1 < args.size())
            dragWidgets << args.at(++i);
        else if (a == QLatin1String("--sprite-only"))
            spriteOnly = true;
        else if (a == QLatin1String("--compact-properties"))
            compactProperties = true;
        else if (a == QLatin1String("--server"))
            serverMode = true;
        else if (a == QLatin1String("--no-tree"))
            withTree = false;
    }

    // make the preview look like the target app (must be set before the .ui is loaded)
    const QJsonArray availableStyles = QJsonArray::fromStringList(QStyleFactory::keys());
    QString styleApplied;
    if (!styleName.isEmpty()) {
        if (QStyle *st = QStyleFactory::create(styleName)) {
            QApplication::setStyle(st);
            styleApplied = styleName;
        }
    }
    // some apps use "style A + palette B" (cleanlooks with the plastique palette, for example)
    if (!paletteFrom.isEmpty()) {
        if (QStyle *ps = QStyleFactory::create(paletteFrom)) {
            QApplication::setPalette(ps->standardPalette());
            delete ps;
        }
    }
    if (!fontSpec.isEmpty()) {
        const QStringList parts = fontSpec.split(QLatin1Char(','));
        const QString fam = parts.value(0).trimmed();
        const int pt = parts.value(1).trimmed().toInt();
        if (!fam.isEmpty())
            QApplication::setFont(QFont(fam, pt > 0 ? pt : 0));
    }
    QString styleSheet;
    QString styleSheetUnreadable;
    if (!qssPath.isEmpty()) {
        QFile qssFile(qssPath);
        if (qssFile.open(QIODevice::ReadOnly))
            styleSheet = QString::fromUtf8(qssFile.readAll());
        else
            styleSheetUnreadable = qssPath;
    }
    // Diagnostics of the global sheet, computed once: the resident renderer is keyed on the
    // sheet content and nothing here depends on a single frame, so no frame pays for a probe.
    const QJsonArray styleSheetIssues = styleSheetDiagnostics(styleSheet, styleSheetUnreadable);
    const auto scopedStyleRules = independentStyleRules(styleSheet);

    auto fail = [](int code, const QString &msg) {
        QJsonObject o;
        o[QStringLiteral("ok")] = false;
        o[QStringLiteral("error")] = msg;
        std::fwrite(QJsonDocument(o).toJson(QJsonDocument::Compact).constData(), 1,
                    size_t(QJsonDocument(o).toJson(QJsonDocument::Compact).size()), stdout);
        return code;
    };

    QStringList previousResources;

    // Render once and return the result JSON. Extracted into a lambda for --server mode:
    // Qt is initialized once, every request then only loads, lays out, grabs and encodes.
    auto renderOne = [&](const QString &uiPath, const QString &uiDir,
                         const QStringList &rccPaths, const QJsonObject &overrides,
                         const QString &pngPath, bool withTree, const QStringList &dragNames, bool spriteOnly,
                         bool compactProperties) -> QJsonObject {
        auto errObj = [](const QString &msg) {
            QJsonObject o;
            o[QStringLiteral("ok")] = false;
            o[QStringLiteral("error")] = msg;
            return o;
        };

    if (uiPath.isEmpty())
        return errObj(QStringLiteral("missing --ui"));

    QFileInfo uiInfo(uiPath);
    if (!uiInfo.exists())
        return errObj(QStringLiteral("no such file: %1").arg(uiPath));

    // Different bundles can contain the same :/ alias. Qt caches pixmaps by that alias.
    const bool resourcesChanged = rccPaths != previousResources;
    if (resourcesChanged) {
        QPixmapCache::clear();
        previousResources = rccPaths;
    }
    FrameResources resources;
    for (const QString &r : rccPaths) {
        if (QResource::registerResource(r))
            resources.loaded << r;
    }
    const UiMeta meta = readUiMeta(uiPath);
    const bool scopeStyleSheet = !scopedStyleRules.isEmpty() && !meta.hasStyleSheet;
    const QString applicationStyleSheet = scopeStyleSheet ? QString() : styleSheet;
    // A resident stylesheet can cache missing icons and old pixmaps even after the
    // global pixmap cache is cleared. Polish it with the new resources registered.
    if (qApp->styleSheet() != applicationStyleSheet || (resourcesChanged && !applicationStyleSheet.isEmpty())) {
        qApp->setStyleSheet(applicationStyleSheet);
    }
    g_customBases = meta.customBases;

    QFile file(uiPath);
    if (!file.open(QIODevice::ReadOnly))
        return errObj(QStringLiteral("cannot open: %1").arg(uiPath));

    PreviewLoader loader(meta.nativeWidgets, meta.customContainers);
    loader.setWorkingDirectory(QDir(uiDir.isEmpty() ? uiInfo.absolutePath() : uiDir));
    const std::unique_ptr<QWidget> form(loader.load(&file, nullptr));
    QWidget *root = form.get();
    if (!root)
        return errObj(QStringLiteral("QUiLoader: %1").arg(loader.errorString()));

    applyDesignerLayoutSizing(root, meta.layoutSizing);

    // post-processing: Line -> draw according to orientation
    const QList<QWidget *> all = root->findChildren<QWidget *>();
    // Designer gives plain container pages their own Window background in edit mode.
    // Fill the page itself so the native tab bar and frame retain their original styling.
    auto prepareTabPages = [](QWidget *widget) {
        auto *tabs = qobject_cast<QTabWidget *>(widget);
        if (!tabs) { return; }
        for (int i = 0; i < tabs->count(); ++i) {
            QWidget *page = tabs->widget(i);
            if (page->metaObject() == &QWidget::staticMetaObject && !page->autoFillBackground()
                && !page->property(kUnknownMark).isValid()) {
                page->setAutoFillBackground(true);
                page->setProperty(kDesignerTabPage, true);
            }
        }
    };
    prepareTabPages(root);
    for (QWidget *widget : all) { prepareTabPages(widget); }
    if (scopeStyleSheet) {
        const auto applyStyle = [&](QWidget *widget) {
            QString css;
            for (const auto &rule : scopedStyleRules) {
                if (widget->inherits(rule.widgetClass.constData())) { css += rule.css; }
            }
            if (!css.isEmpty() && widget->styleSheet().isEmpty()) {
                widget->setProperty(kAuthoredStyleSheet, widget->styleSheet());
                widget->setStyleSheet(css);
            }
        };
        applyStyle(root);
        for (QWidget *widget : all) { applyStyle(widget); }
    }
    for (QWidget *w : all) {
        if (auto *toolbox = qobject_cast<QToolBox *>(w)) {
            const auto spacing = toolbox->property("tabSpacing");
            if (spacing.isValid() && toolbox->layout()) { toolbox->layout()->setSpacing(spacing.toInt()); }
        }
        if (!w->property(kLineMark).toBool())
            continue;
        if (auto *frame = qobject_cast<QFrame *>(w)) {
            // QUiLoader cannot apply Designer's "orientation" to a QFrame, so the direction is
            // taken from the .ui; a box that is taller than it is wide is the fallback for
            // hand-written forms that leave the property out.
            QString ori = meta.lineOrientation.value(w->objectName());
            if (ori.isEmpty())
                ori = w->property("orientation").toString();
            if (ori.isEmpty())
                ori = w->height() > w->width() ? QStringLiteral("Qt::Vertical")
                                               : QStringLiteral("Qt::Horizontal");
            frame->setFrameShape(ori.contains(QLatin1String("Vertical")) ? QFrame::VLine
                                                                        : QFrame::HLine);
            frame->setFrameShadow(QFrame::Sunken);
        }
    }

    if (!overrides.isEmpty())
        applyOverrides(root, overrides);

    // show() can hand the root widget over to its size hint, which made palette previews render
    // larger than the widget that actually gets created; keep the size the .ui declares.
    const QSize declaredSize = root->size();
#if defined(Q_OS_WIN) && QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
    if (themeWindow.handle()) {
        if (QScreen *screen = themeWindow.screen()) {
            root->setAttribute(Qt::WA_DontShowOnScreen);
            root->move(screen->geometry().topLeft());
            root->winId();
            root->windowHandle()->setScreen(screen);
        }
    }
#endif
    root->show();
    QCoreApplication::processEvents();
    if (!declaredSize.isEmpty() && root->size() != declaredSize) {
        root->resize(declaredSize);
        QCoreApplication::processEvents();
    }
    // An empty page container can have a zero size hint when used as the whole form.
    if (root->size().isEmpty() && (qobject_cast<QTabWidget *>(root)
        || qobject_cast<QStackedWidget *>(root) || qobject_cast<QToolBox *>(root))) {
        root->resize(root->size().expandedTo(QSize(160, 90)));
        QCoreApplication::processEvents();
    }

    // Static preview: show() hands the focus to the first editable widget and paints a focus
    // frame. That is "running" rather than "designing" and makes the preview look dirty.
    if (QWidget *focus = QApplication::focusWidget())
        focus->clearFocus();
    QCoreApplication::processEvents();

    // Native styles can set a font during polish, copying application defaults into a
    // mask that already includes inherited fields. Use the .ui declarations to tell
    // those inherited fields apart from actual overrides, even with a QSS proxy.
    QHash<const QWidget *, uint> declaredFontFields;
    if (!meta.explicitFontFields.isEmpty()) {
        declaredFontFields.insert(root, meta.explicitFontFields.value(root->objectName()));
    }
    bool fontChanged = false;
    for (QWidget *widget : all) {
        if (declaredFontFields.isEmpty()) { break; }
        const QWidget *parent = widget->parentWidget();
        const uint own = meta.explicitFontFields.value(widget->objectName());
        const bool inheritsParent = parent && (!widget->isWindow() || widget->testAttribute(Qt::WA_WindowPropagation));
        const uint inherited = inheritsParent ? declaredFontFields.value(parent) : 0;
        declaredFontFields.insert(widget, own | inherited);
        const uint fields = inherited & ~own;
        if (!fields || (!widget->testAttribute(Qt::WA_StyleSheet) && !parent->testAttribute(Qt::WA_StyleSheet))) {
            continue;
        }
        const QFont current = widget->font();
        const QVariant saved = widget->property("_q_styleSheetWidgetFont");
        QFont local = saved.isValid() ? saved.value<QFont>() : current;
        setFontMask(local, (fontMask(local) | own) & ~fields);
        QFont resolved = local.resolve(parent->font());
        setFontMask(resolved, fontMask(current) | inherited | own);
        if (current == resolved) { continue; }
        widget->setFont(resolved);
        // Reapply rules on this widget so an explicit QSS font declaration still wins.
        const bool propagate = QApplication::testAttribute(Qt::AA_UseStyleSheetPropagationInWidgetStyles);
        QApplication::setAttribute(Qt::AA_UseStyleSheetPropagationInWidgetStyles, true);
        widget->style()->polish(widget);
        QApplication::setAttribute(Qt::AA_UseStyleSheetPropagationInWidgetStyles, propagate);
        fontChanged = true;
    }
    if (fontChanged) { QCoreApplication::processEvents(); }

    QJsonObject dragImages;
    QJsonObject dragImageSizes;
    if (!dragNames.isEmpty()) {
        const QSet<QString> names(dragNames.begin(), dragNames.end());
        QList<QWidget *> targets;
        for (QWidget *widget : all) {
            if (names.contains(widget->objectName()) && widget->isVisible())
                targets.append(widget);
        }
        if (targets.size() != names.size())
            return errObj(QStringLiteral("cannot capture drag widgets"));
        for (QWidget *widget : targets) {
            const auto footprint = overrides.value(widget->objectName()).toObject()
                .value(QStringLiteral("paletteFootprint"));
            if (footprint.isBool()) {
                const QSize requested = footprint.toBool() ? widget->sizeHint() : widget->size();
                QSize size = requested.expandedTo(widget->minimumSizeHint());
                if (size.isEmpty())
                    size = size.expandedTo(QSize(16, 16));
                if (size.width() <= 2048 && size.height() <= 2048)
                    widget->resize(size);
            }
            const QPixmap pixmap = widget->grab();
            if (pixmap.isNull())
                return errObj(QStringLiteral("cannot capture drag widget: %1").arg(widget->objectName()));
            dragImages[widget->objectName()] = encodePng(pixmap);
            dragImageSizes[widget->objectName()] = logicalSize(widget->size());
        }
        if (spriteOnly) {
            return QJsonObject{{QStringLiteral("ok"), true}, {QStringLiteral("png"), QString()},
                               {QStringLiteral("dragImages"), dragImages},
                               {QStringLiteral("dragImageSizes"), dragImageSizes}};
        }
        // Keep the layout stable while the backdrop omits the moving widgets.
        for (QWidget *widget : targets) {
            QSizePolicy policy = widget->sizePolicy();
            policy.setRetainSizeWhenHidden(true);
            widget->setSizePolicy(policy);
            widget->hide();
        }
        if (QWidget *focus = QApplication::focusWidget())
            focus->clearFocus();
    }

    const QPixmap pm = root->grab();
    if (pm.isNull())
        return errObj(QStringLiteral("grab failed"));

    if (!pngPath.isEmpty())
        pm.save(pngPath);

    QJsonObject out;
    out[QStringLiteral("ok")] = true;
    out[QStringLiteral("file")] = uiPath;
    out[QStringLiteral("size")] = logicalSize(root->size());
    out[QStringLiteral("pixelSize")] = logicalSize(pm.size());
    out[QStringLiteral("png")] = encodePng(pm);
    if (!dragImages.isEmpty()) {
        out[QStringLiteral("dragImages")] = dragImages;
        out[QStringLiteral("dragImageSizes")] = dragImageSizes;
    }
    QString effStyle = QApplication::style()->objectName();
    if (effStyle.isEmpty()) // with a global qss, style() is a stylesheet proxy with an empty name
        effStyle = styleApplied.isEmpty() ? QStringLiteral("stylesheet") : styleApplied;
    out[QStringLiteral("style")] = effStyle;
    out[QStringLiteral("font")] = QApplication::font().family()
        + QLatin1Char(',') + QString::number(QApplication::font().pointSize());
    out[QStringLiteral("styleSheet")] = !styleSheet.isEmpty();
    if (!styleSheetIssues.isEmpty())
        out[QStringLiteral("styleSheetIssues")] = styleSheetIssues;
    out[QStringLiteral("platform")] = QGuiApplication::platformName();
    QJsonArray rcc;
    for (const QString &r : resources.loaded)
        rcc.append(r);
    out[QStringLiteral("rcc")] = rcc;
    out[QStringLiteral("customWidgets")] = QJsonObject();
    if (withTree) {
        // Query the live Qt resource namespace, including aliases from registered binary bundles.
        QJsonArray missing;
        for (const QString &path : meta.imageResourcePaths) {
            if (!QFileInfo(path).isFile()) { missing.append(path); }
        }
        out[QStringLiteral("missingImageResources")] = missing;
        out[QStringLiteral("availableStyles")] = availableStyles;
        PropertyCache cache;
        cache.compact = compactProperties;
        int hoverPixelBudget = 1000000;
        out[QStringLiteral("root")] = dumpWidget(root, root, cache, hoverPixelBudget, loader.declaredWidgets);
        out[QStringLiteral("paletteTables")] = cache.palettes;
        out[QStringLiteral("paletteRecords")] = cache.brushes.records();
        if (compactProperties) { out[QStringLiteral("propertySchemas")] = cache.schemas(); }
    }

    QJsonObject cw;
    for (auto it = meta.customBases.begin(); it != meta.customBases.end(); ++it)
        cw[it.key()] = it.value();
    out[QStringLiteral("customWidgets")] = cw;

        return out;
    };

    // server mode: one JSON request per line, one JSON result per line
    if (serverMode) {
        QTextStream in(stdin);
        QTextStream outStream(stdout);
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
        in.setCodec("UTF-8");
        outStream.setCodec("UTF-8");
#endif
        for (;;) {
            const QString line = in.readLine();
            if (line.isNull())
                break;
            if (line.trimmed().isEmpty())
                continue;
            const QJsonObject req = QJsonDocument::fromJson(line.toUtf8()).object();
            QStringList rccs;
            const QJsonArray arr = req.value(QStringLiteral("rcc")).toArray();
            for (const QJsonValue &v : arr)
                rccs << v.toString();
            QStringList dragNames;
            for (const QJsonValue &name : req.value(QStringLiteral("dragWidgets")).toArray())
                dragNames << name.toString();
            const QJsonObject res = renderOne(
                req.value(QStringLiteral("ui")).toString(),
                req.value(QStringLiteral("uiDir")).toString(), rccs,
                req.value(QStringLiteral("overrides")).toObject(), QString(),
                req.value(QStringLiteral("tree")).toBool(true), dragNames,
                req.value(QStringLiteral("spriteOnly")).toBool(),
                req.value(QStringLiteral("compactProperties")).toBool());
            outStream << QString::fromUtf8(QJsonDocument(res).toJson(QJsonDocument::Compact))
                      << QLatin1Char('\n');
            outStream.flush();
        }
        return 0;
    }

    QJsonObject overrides;
    if (!overridesPath.isEmpty()) {
        QFile file(overridesPath);
        if (file.open(QIODevice::ReadOnly))
            overrides = QJsonDocument::fromJson(file.readAll()).object();
    }
    const QJsonObject res = renderOne(uiPath, uiDir, rccPaths, overrides, pngPath, withTree, dragWidgets, spriteOnly,
                                     compactProperties);
    const QByteArray json = QJsonDocument(res).toJson(QJsonDocument::Compact);
    std::fwrite(json.constData(), 1, size_t(json.size()), stdout);
    std::fflush(stdout);
    return res.value(QStringLiteral("ok")).toBool() ? 0 : 2;
}
