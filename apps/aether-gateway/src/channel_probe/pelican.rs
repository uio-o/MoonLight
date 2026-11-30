use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

pub(crate) const PROMPT: &str = "生成一幅鹈鹕骑自行车的完整独立 SVG 动画。只输出 SVG XML，使用 viewBox、基本几何和路径。画出长喙喉囊、鸟身、双轮车架、鸟骑在车座且足部接近踏板，使用 animateTransform 让带辐条的车轮绕轴转动。禁用脚本、外链、CSS、HTML、滤镜。";
pub(crate) const OUTPUT_TOKENS: u32 = 4096;

pub(crate) fn assess(reply: &str) -> (serde_json::Value, String) {
    let svg = reply.trim();
    match analyze(svg) {
        Ok(evidence) => {
            let coverage = evidence.scores.iter().flatten().count();
            let total = evidence.total();
            let verdict = total.map(|score| match score {
                10..=12 => "正常",
                6..=9 => "可疑",
                _ => "本次表现较差",
            });
            let reasons = [
                "独立 SVG 解析闭合并找到正半径图形",
                "椭圆鸟身上方有小头部，头部相邻长喙及下垂轮廓",
                if evidence.scores[2] == Some(2) {
                    "发现等径双轮以及由两个轮轴通向上方的车架线段"
                } else {
                    "发现水平分离、半径相近的两个轮圈"
                },
                "鸟身在车架上方，肢体线段从鸟身下缘延伸到两轴间",
                evidence.animation.description(),
                "识别到的主体处于画框内，具备骑乘关系与动画判据",
            ];
            let evidence_text: Vec<_> = evidence
                .scores
                .iter()
                .zip(reasons)
                .enumerate()
                .map(|(index, (score, reason))| {
                    if index == 4 && score.is_none() {
                        return Some(reason);
                    }
                    score.map(|points| {
                        if points == 0 && index != 4 {
                            "画面仅由一至两个圆构成，缺少该项所需的主体结构"
                        } else {
                            reason
                        }
                    })
                })
                .collect();
            (
                serde_json::json!({"has_artwork":true,"preview":true,"scores":evidence.scores,"evidence":evidence_text,"coverage":coverage,"total":total,"verdict":verdict}),
                verdict
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("覆盖 {coverage}/6，需看作品确认")),
            )
        }
        Err(reason) => (
            serde_json::json!({"has_artwork":true,"preview":false,"coverage":0,"scoring_failed":true}),
            format!("未评分：{reason}，需看作品确认"),
        ),
    }
}

#[derive(Default)]
struct Group {
    container: bool,
    shape: bool,
    nested: bool,
    fill: bool,
    stroke: bool,
    wheel: Option<Oval>,
    rotation: Option<(f64, f64)>,
    circles: usize,
    spokes: Vec<(f64, f64, f64, f64)>,
    shape_start: usize,
    translations: usize,
}

#[derive(Clone, Copy, PartialEq)]
struct Oval {
    x: f64,
    y: f64,
    rx: f64,
    ry: f64,
}

impl Oval {
    fn shares_bicycle_axle_line(self, other: Self) -> bool {
        let span = (other.x - self.x).abs();
        (2.2 * self.rx..=8.0 * self.rx).contains(&span)
            && (other.y - self.y).abs() < self.rx * 0.2
            && (other.rx - self.rx).abs() < self.rx * 0.15
    }

    fn has_diameter(self, (x, y, end_x, end_y): (f64, f64, f64, f64)) -> bool {
        let near = |value: f64| value.abs() < self.rx * 0.05;
        let on_rim = |x: f64, y: f64| near((x - self.x).hypot(y - self.y) - self.rx);
        near((x + end_x) / 2.0 - self.x)
            && near((y + end_y) / 2.0 - self.y)
            && on_rim(x, y)
            && on_rim(end_x, end_y)
    }
}

#[derive(Debug, PartialEq)]
enum AnimationEvidence {
    NoGeometry,
    Still,
    WholeTranslation,
    WheelRotation,
    UnidentifiedRotation,
    UnverifiedTranslation,
}

impl AnimationEvidence {
    fn score(&self) -> Option<u8> {
        match self {
            Self::Still | Self::WholeTranslation => Some(0),
            Self::WheelRotation => Some(1),
            _ => None,
        }
    }

    fn description(&self) -> &'static str {
        match self {
            Self::NoGeometry => "缺少可确认的绘图对象，需看作品确认",
            Self::Still => "解析范围内未发现运动",
            Self::WholeTranslation => "所有绘图对象仅随整图等量平移，未发现局部骑行动作",
            Self::WheelRotation => "旋转中心与轮圈圆心重合，穿过圆心的可见辐条及同高近等径的第二轮圈支持识别车轮。已确认车轮转动，踏板和骑行动作协调性需看作品确认",
            Self::UnidentifiedRotation => "检测到旋转，无法确定旋转对象属于骑行部件，需看作品确认",
            Self::UnverifiedTranslation => "检测到局部或多处平移，无法确认骑行部件的动作，需看作品确认",
        }
    }
}

fn axial_spoke(path: &str) -> Option<(f64, f64, f64, f64)> {
    let (start, distance) = path.split_once(['h', 'v'])?;
    let mut coords = start.split_ascii_whitespace();
    let x: f64 = coords.next()?.parse().ok()?;
    let y: f64 = coords.next()?.parse().ok()?;
    if coords.next().is_some() {
        return None;
    }
    let delta: f64 = distance.parse().ok()?;
    if path.contains('h') {
        Some((x, y, x + delta, y))
    } else {
        Some((x, y, x, y + delta))
    }
}

#[derive(Default)]
struct Drawing {
    shape_count: usize,
    circles: Vec<Oval>,
    bodies: Vec<Oval>,
    bills: Vec<(f64, f64, f64, f64)>,
    lines: Vec<(f64, f64, f64, f64)>,
    view: Option<(f64, f64, f64, f64)>,
}

impl Drawing {
    fn observe(&mut self, name: &[u8], node: &BytesStart<'_>) -> Result<(), &'static str> {
        let number = |key| -> Option<f64> {
            attr(node, key)
                .ok()??
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
        };
        let numbers = |s: &str| {
            s.split(|c: char| c.is_ascii_whitespace() || c == ',')
                .filter(|x| !x.is_empty())
                .take(65)
                .map(str::parse::<f64>)
                .collect::<Result<Vec<_>, _>>()
                .ok()
                .filter(|v| v.iter().all(|n| n.is_finite()))
        };
        match name {
            b"svg" => {
                if let Some(values) = attr(node, b"viewBox")?.and_then(numbers) {
                    if let [x, y, w, h] = values[..] {
                        if w > 0.0 && h > 0.0 {
                            self.view = Some((x, y, w, h));
                        }
                    }
                }
            }
            b"circle" | b"ellipse" => {
                let radii = if name == b"circle" {
                    number(b"r").map(|r| (r, r))
                } else {
                    number(b"rx").zip(number(b"ry"))
                };
                if let Some((rx, ry)) = radii.filter(|(x, y)| *x > 0.0 && *y > 0.0) {
                    let dest = if name == b"circle" {
                        &mut self.circles
                    } else {
                        &mut self.bodies
                    };
                    let oval = Oval {
                        x: number(b"cx").unwrap_or(0.0),
                        y: number(b"cy").unwrap_or(0.0),
                        rx,
                        ry,
                    };
                    if dest.len() < 64 && !dest.contains(&oval) {
                        dest.push(oval);
                    }
                }
            }
            b"polygon" if self.bills.len() < 64 => {
                if let Some(points) = attr(node, b"points")?.and_then(numbers) {
                    if (6..=32).contains(&points.len()) && points.len() % 2 == 0 {
                        let mut bounds = (
                            f64::INFINITY,
                            f64::INFINITY,
                            f64::NEG_INFINITY,
                            f64::NEG_INFINITY,
                        );
                        for pair in points.chunks_exact(2) {
                            bounds = (
                                bounds.0.min(pair[0]),
                                bounds.1.min(pair[1]),
                                bounds.2.max(pair[0]),
                                bounds.3.max(pair[1]),
                            );
                        }
                        self.bills.push(bounds);
                    }
                }
            }
            b"line" if self.lines.len() < 64 => {
                if let (Some(x), Some(y), Some(u), Some(v)) =
                    (number(b"x1"), number(b"y1"), number(b"x2"), number(b"y2"))
                {
                    self.lines.push((x, y, u, v));
                }
            }
            _ => (),
        }
        Ok(())
    }

    fn scores(&self, animation: Option<u8>) -> [Option<u8>; 6] {
        let wheels = self.circles.iter().find_map(|left| {
            self.circles
                .iter()
                .find(|right| left.x < right.x && left.shares_bicycle_axle_line(**right))
                .map(|right| (left, right))
        });
        let bird = self.bodies.iter().find(|body| {
            body.rx > body.ry
                && self.circles.iter().any(|head| {
                    head.rx < body.ry
                        && head.y < body.y - body.ry
                        && body.y - head.y < body.ry * 5.0
                        && (head.x - body.x).abs() < body.rx * 2.0
                        && self.bills.iter().any(|&(x, y, u, v)| {
                            let width = u - x;
                            let depth = v - y;
                            width >= head.rx * 2.0
                                && depth >= head.rx * 0.4
                                && width > 2.0 * depth
                                && (y - head.y).abs() < head.ry
                                && ((x - head.x - head.rx).abs() < head.rx
                                    || (u - head.x + head.rx).abs() < head.rx)
                        })
                })
        });
        let frame = wheels.is_some_and(|(left, right)| {
            let upper_joint = |wheel: &Oval, x: f64, y: f64, u: f64, v: f64| {
                (x - wheel.x).abs() < wheel.rx * 0.2
                    && (y - wheel.y).abs() < wheel.ry * 0.2
                    && u > left.x
                    && u < right.x
                    && v < wheel.y - wheel.ry
            };
            [left, right].iter().all(|wheel| {
                self.lines.iter().any(|&(x, y, u, v)| {
                    upper_joint(wheel, x, y, u, v) || upper_joint(wheel, u, v, x, y)
                })
            })
        });
        let riding = bird.zip(wheels).filter(|(body, (left, right))| {
            frame
                && body.x > left.x
                && body.x < right.x
                && body.y + body.ry < left.y - left.ry
                && self.lines.iter().any(|&(x, y, u, v)| {
                    let touches = |x: f64, y: f64| {
                        (x - body.x).abs() < body.rx && (y - body.y - body.ry).abs() < body.ry * 0.4
                    };
                    let crank = |x: f64, y: f64| {
                        (x - (left.x + right.x) / 2.0).abs() < left.rx
                            && (y - left.y).abs() < left.ry
                    };
                    (touches(x, y) && crank(u, v)) || (touches(u, v) && crank(x, y))
                })
        });
        let inside = self.view.is_some_and(|(x, y, w, h)| {
            self.circles.iter().chain(&self.bodies).all(|o| {
                o.x - o.rx >= x && o.x + o.rx <= x + w && o.y - o.ry >= y && o.y + o.ry <= y + h
            })
        });
        let geometry = !self.circles.is_empty() || !self.bodies.is_empty();
        let only_circles = (1..=2).contains(&self.shape_count)
            && self.circles.len() == self.shape_count
            && animation == Some(0);
        let absent = only_circles.then_some(0);
        let saddle = riding.is_some_and(|(body, _)| {
            self.lines.iter().any(|&(x, y, u, v)| {
                (y - v).abs() < body.ry * 0.15
                    && (body.y + body.ry - y).abs() < body.ry * 0.25
                    && x.min(u) < body.x
                    && x.max(u) > body.x
                    && (x - u).abs() < body.rx * 2.0
            })
        });
        [
            geometry.then_some(if inside { 2 } else { 1 }),
            bird.map(|_| 2).or(absent),
            wheels.map(|_| if frame { 2 } else { 1 }).or(absent),
            riding.map(|_| if saddle { 2 } else { 1 }).or(absent),
            animation,
            (inside && riding.is_some() && animation.is_some())
                .then_some(if saddle && animation == Some(2) { 2 } else { 1 })
                .or(absent),
        ]
    }
}

#[derive(Debug, PartialEq)]
pub struct Evidence {
    pub scores: [Option<u8>; 6],
    animation: AnimationEvidence,
}

impl Evidence {
    pub fn total(&self) -> Option<u8> {
        self.scores.iter().copied().sum()
    }
}

pub fn analyze(svg: &str) -> Result<Evidence, &'static str> {
    let mut reader = Reader::from_str(svg);
    let mut stack = Vec::<Group>::new();
    let mut seen_root = false;
    let mut rotation_detected = false;
    let mut rotating_wheels = Vec::new();
    let mut translations = 0;
    let mut largest_translated_group = 0;
    let mut drawable = false;
    let mut drawing = Drawing::default();
    loop {
        let event = reader.read_event().map_err(|_| "Malformed XML")?;
        let empty = matches!(event, Event::Empty(_));
        match event {
            Event::Start(node) | Event::Empty(node) => {
                let root = stack.is_empty();
                let name = node.name();
                if root
                    && (seen_root
                        || name.as_ref() != b"svg"
                        || attr(&node, b"xmlns")? != Some("http://www.w3.org/2000/svg"))
                {
                    return Err("Expected a single SVG document");
                }
                seen_root = true;
                for attribute in node.attributes() {
                    let attribute = attribute.map_err(|_| "Malformed attribute")?;
                    let key = attribute.key.as_ref();
                    if key == b"xmlns" && !root {
                        return Err("Unsupported namespace change");
                    }
                    if !matches!(
                        key,
                        b"xmlns"
                            | b"viewBox"
                            | b"width"
                            | b"height"
                            | b"id"
                            | b"cx"
                            | b"cy"
                            | b"r"
                            | b"rx"
                            | b"ry"
                            | b"d"
                            | b"x"
                            | b"y"
                            | b"x1"
                            | b"x2"
                            | b"y1"
                            | b"y2"
                            | b"points"
                            | b"fill"
                            | b"stroke"
                            | b"stroke-width"
                            | b"attributeName"
                            | b"type"
                            | b"from"
                            | b"to"
                            | b"dur"
                            | b"repeatCount"
                    ) {
                        return Err("Unsupported SVG attribute");
                    }
                    if matches!(key, b"fill" | b"stroke")
                        && !attribute
                            .value
                            .iter()
                            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'#')
                    {
                        return Err("Unsupported paint");
                    }
                }
                let container = matches!(name.as_ref(), b"svg" | b"g");
                let shape = matches!(
                    name.as_ref(),
                    b"circle" | b"ellipse" | b"line" | b"path" | b"polyline" | b"polygon" | b"rect"
                );
                let inherited = stack.last();
                if inherited.is_some_and(|p| {
                    !p.container && !(p.shape && name.as_ref() == b"animateTransform")
                }) {
                    return Err("Unsupported SVG nesting");
                }
                let painted = |value: &str| !matches!(value, "none" | "transparent");
                let fill = attr(&node, b"fill")?
                    .map(painted)
                    .unwrap_or(inherited.is_none_or(|p| p.fill));
                let stroke = attr(&node, b"stroke")?
                    .map(painted)
                    .unwrap_or(inherited.is_some_and(|p| p.stroke));
                if shape && ((!fill && !stroke) || (name.as_ref() == b"line" && !stroke)) {
                    return Err("Unverified invisible geometry");
                }
                if container {
                    if let Some(group) = stack.last_mut() {
                        group.nested = true;
                    }
                }
                let parent = stack.last_mut();
                drawing.observe(name.as_ref(), &node)?;
                if shape {
                    drawing.shape_count += 1;
                }
                match name.as_ref() {
                    b"svg" if root => (),
                    b"g" | b"title" | b"desc" => (),
                    b"circle" | b"ellipse" | b"path" | b"rect" | b"line" | b"polygon"
                    | b"polyline" => {
                        let parent = parent.ok_or("Missing shape parent")?;
                        drawable = true;
                        if name.as_ref() == b"circle" {
                            parent.circles += 1;
                            let radius =
                                attr(&node, b"r")?.and_then(|value| value.parse::<f64>().ok());
                            let x = attr(&node, b"cx")?.unwrap_or("0").parse::<f64>();
                            let y = attr(&node, b"cy")?.unwrap_or("0").parse::<f64>();
                            if let (Some(radius), Ok(x), Ok(y)) = (radius, x, y) {
                                if radius.is_finite()
                                    && radius > 0.0
                                    && x.is_finite()
                                    && y.is_finite()
                                {
                                    parent.wheel = Some(Oval {
                                        x,
                                        y,
                                        rx: radius,
                                        ry: radius,
                                    });
                                }
                            }
                        }
                        if stroke && parent.spokes.len() < 8 {
                            if name.as_ref() == b"path" {
                                if let Some(path) = attr(&node, b"d")?
                                    .and_then(|path| path.trim_start().strip_prefix('M'))
                                {
                                    parent.spokes.extend(
                                        path.split('M')
                                            .filter_map(|segment| axial_spoke(segment.trim()))
                                            .take(8 - parent.spokes.len()),
                                    );
                                }
                            } else if name.as_ref() == b"line" {
                                if let [Some(x), Some(y), Some(end_x), Some(end_y)] =
                                    [b"x1", b"y1", b"x2", b"y2"].map(|key| {
                                        attr(&node, key)
                                            .ok()
                                            .flatten()
                                            .and_then(|value| value.parse::<f64>().ok())
                                    })
                                {
                                    parent.spokes.push((x, y, end_x, end_y));
                                }
                            }
                        }
                    }
                    b"animateTransform" => {
                        if attr(&node, b"attributeName")? != Some("transform") {
                            return Err("Unsupported animation target");
                        }
                        let duration = attr(&node, b"dur")?
                            .and_then(|v| v.strip_suffix('s'))
                            .and_then(|v| v.parse::<f64>().ok());
                        if !duration.is_some_and(|v| v.is_finite() && v > 0.0) {
                            return Err("Unverified duration");
                        }
                        let numbers = |value: &str| {
                            value
                                .split(|c: char| c.is_ascii_whitespace() || c == ',')
                                .filter(|s| !s.is_empty())
                                .map(str::parse::<f64>)
                                .collect::<Result<Vec<_>, _>>()
                        };
                        let from = numbers(attr(&node, b"from")?.ok_or("Missing animation start")?)
                            .map_err(|_| "Invalid animation start")?;
                        let to = numbers(attr(&node, b"to")?.ok_or("Missing animation end")?)
                            .map_err(|_| "Invalid animation end")?;
                        if !from.iter().chain(&to).all(|v| v.is_finite()) {
                            return Err("Invalid animation range");
                        }
                        match attr(&node, b"type")? {
                            Some("rotate")
                                if from.len() == to.len() && matches!(from.len(), 1 | 3) =>
                            {
                                if from[0] != to[0] {
                                    rotation_detected = true;
                                    if let ([_, start_x, start_y], [_, end_x, end_y]) =
                                        (from.as_slice(), to.as_slice())
                                    {
                                        if (start_x, start_y) == (end_x, end_y) {
                                            parent.ok_or("Missing animation parent")?.rotation =
                                                Some((*end_x, *end_y));
                                        }
                                    }
                                }
                            }
                            Some("translate")
                                if from.len() == to.len() && (1..=2).contains(&to.len()) =>
                            {
                                if from != to {
                                    translations += 1;
                                    parent.ok_or("Missing animation parent")?.translations += 1;
                                }
                            }
                            _ => return Err("Unverified animation"),
                        }
                    }
                    _ => return Err("Unsupported SVG element"),
                }
                if !empty {
                    stack.push(Group {
                        container,
                        shape,
                        fill,
                        stroke,
                        shape_start: drawing.shape_count - usize::from(shape),
                        ..Default::default()
                    });
                }
            }
            Event::End(_) => {
                let group = stack.pop().ok_or("Unexpected end tag")?;
                if group.translations != 0 {
                    largest_translated_group =
                        largest_translated_group.max(drawing.shape_count - group.shape_start);
                }
                if group.container && !group.nested && group.circles == 1 {
                    if let Some(wheel) = group.wheel.filter(|wheel| {
                        group.rotation == Some((wheel.x, wheel.y))
                            && group.spokes.iter().any(|spoke| wheel.has_diameter(*spoke))
                    }) {
                        if rotating_wheels.len() < 64 && !rotating_wheels.contains(&wheel) {
                            rotating_wheels.push(wheel);
                        }
                    }
                }
            }
            Event::Eof if stack.is_empty() && seen_root => break,
            Event::Text(text)
                if !stack.is_empty() || text.as_ref().iter().all(u8::is_ascii_whitespace) =>
            {
                ()
            }
            Event::Comment(_) => (),
            _ => return Err("Incomplete or unsupported XML"),
        }
    }
    let animation = if !drawable {
        AnimationEvidence::NoGeometry
    } else if rotating_wheels.iter().any(|wheel| {
        drawing
            .circles
            .iter()
            .any(|other| wheel.shares_bicycle_axle_line(*other))
    }) {
        AnimationEvidence::WheelRotation
    } else if rotation_detected {
        AnimationEvidence::UnidentifiedRotation
    } else if translations == 1 && largest_translated_group == drawing.shape_count {
        AnimationEvidence::WholeTranslation
    } else if translations != 0 {
        AnimationEvidence::UnverifiedTranslation
    } else {
        AnimationEvidence::Still
    };
    Ok(Evidence {
        scores: drawing.scores(animation.score()),
        animation,
    })
}

fn attr<'a>(node: &'a BytesStart<'_>, key: &[u8]) -> Result<Option<&'a str>, &'static str> {
    for attribute in node.attributes() {
        let attribute = attribute.map_err(|_| "Malformed attribute")?;
        if attribute.key.as_ref() == key {
            if let std::borrow::Cow::Borrowed(value) = attribute.value {
                return std::str::from_utf8(value)
                    .map(Some)
                    .map_err(|_| "Invalid UTF-8");
            }
            return Err("Unsupported attribute encoding");
        }
    }
    Ok(None)
}

#[cfg(test)]
const ROTATION: &str = include_str!("../../../../tests/fixtures/pelican/rotation.svg");

#[cfg(test)]
pub(crate) fn large_test_artwork() -> String {
    let (root, drawing) = ROTATION.split_once('>').unwrap();
    format!(
        "{root}>{}<!--{}-->{drawing}",
        "<g/>".repeat(500_001),
        " ".repeat(3 * 1024 * 1024)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measure_local_samples() {
        let case = std::env::var("PELICAN_SAMPLE").unwrap_or_default();
        let large = (case == "large").then(large_test_artwork);
        let sample = large.as_deref().unwrap_or(ROTATION);
        let iterations = if large.is_some() { 11 } else { 51 };
        let mut elapsed = Vec::new();
        for _ in 0..iterations {
            let start = std::time::Instant::now();
            std::hint::black_box(analyze(std::hint::black_box(sample)).unwrap());
            elapsed.push(start.elapsed().as_nanos());
        }
        elapsed.sort_unstable();
        println!(
            "bytes={} iterations={} median_ns={} p95_ns={}",
            sample.len(),
            iterations,
            elapsed[iterations / 2],
            elapsed[(iterations * 95).div_ceil(100) - 1]
        );
    }

    #[test]
    fn complete_score_requires_geometric_evidence_for_every_dimension() {
        let source=include_str!("../../../../tests/fixtures/pelican/rotation.svg").replace("</svg>","<polygon points='102,18 128,18 110,25' fill='orange'/><g stroke='black'><line x1='40' y1='90' x2='65' y2='58'/><line x1='125' y1='90' x2='111' y2='58'/><line x1='65' y1='54' x2='84' y2='85'/></g></svg>");
        let (summary, _) = assess(&source);
        assert_eq!(summary["coverage"], 6);
        assert_eq!(summary["total"], 9);
        assert_eq!(summary["verdict"], "可疑");
        let poor = assess("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><circle cx='50' cy='50' r='2'/></svg>").0;
        assert_eq!(poor["total"], 2);
        assert_eq!(poor["verdict"], "本次表现较差");
        assert!(assess("generation failed").0["scores"].is_null());
    }

    #[test]
    fn scores_artwork_after_more_than_half_a_million_nodes_and_four_mib() {
        let artwork = large_test_artwork();
        assert!(artwork.len() > 4 * 1024 * 1024);
        assert!(artwork.matches("<g/>").count() > 500_000);
        let (summary, _) = assess(&artwork);
        assert_eq!(summary["scores"][2], 1);
        assert_eq!(summary["scores"][4], 1);
        assert!(summary.get("artwork").is_none());
    }

    #[test]
    fn scripts_disable_svg_preview_and_leave_scores_unset() {
        let artwork = ROTATION.replace("</svg>", "<script>alert(1)</script></svg>");
        let (summary, reason) = assess(&artwork);
        assert_eq!(summary["has_artwork"], true);
        assert_eq!(summary["preview"], false);
        assert!(summary["scores"].is_null());
        assert!(reason.contains("Unsupported SVG element"));
    }

    #[test]
    fn motion_controls() {
        for (sample, expected, reason) in [
            (
                include_str!("../../../../tests/fixtures/pelican/rotation.svg"),
                1,
                "辐条",
            ),
            (
                include_str!("../../../../tests/fixtures/pelican/no-ids.svg"),
                1,
                "辐条",
            ),
            (
                include_str!("../../../../tests/fixtures/pelican/stationary.svg"),
                0,
                "未发现运动",
            ),
            (
                include_str!("../../../../tests/fixtures/pelican/whole-translation.svg"),
                0,
                "整图等量平移",
            ),
        ] {
            let evidence = analyze(sample).unwrap();
            assert_eq!(evidence.scores[4], Some(expected));
            assert_eq!(evidence.total(), None);
            assert!(evidence.animation.description().contains(reason));
        }
    }

    #[test]
    fn rotation_with_no_geometric_identification_is_unscored() {
        let unlabeled = include_str!("../../../../tests/fixtures/pelican/no-ids.svg");
        let no_spokes = unlabeled.replace("M20 90h40 M40 70v40", "M20 92h5");
        let mislabeled = ROTATION.replace("M20 90h40 M40 70v40", "M20 92h5");
        for artwork in [no_spokes, mislabeled] {
            let (summary, reason) = assess(&artwork);
            assert!(summary["scores"][4].is_null());
            assert!(summary["total"].is_null());
            assert!(summary["evidence"][4]
                .as_str()
                .unwrap()
                .contains("检测到旋转"));
            assert!(reason.contains("需看作品确认"));
        }
    }
}
