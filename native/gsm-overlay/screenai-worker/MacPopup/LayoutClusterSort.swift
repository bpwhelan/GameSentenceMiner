import Foundation

private let radToDeg = layoutRadToDeg

func floatBox(_ b: RotatedBox) -> RBox {
    RBox(x: Float(b.left), y: Float(b.top), w: Float(b.width), h: Float(b.height), angle: normalizeAngle(b.angle))
}

// MARK: - RobustBoxEstimation

/// rotation_util::RobustAngleEstimation: votes for the dominant axis direction, then takes the median of the angles
/// relative to it.
private func robustAngle(_ angles: [Float]) -> Float {
    if angles.isEmpty { return 0 }
    let dirs: [(x: Float, y: Float)] = [(1, 0), (0, 1), (-1, 0), (0, -1)]
    var votes = [0, 0, 0, 0]
    var unit: [(c: Float, s: Float)] = []
    for a in angles {
        let r = sinCos(a * degToRad)
        var best = 0
        for k in 1..<4 {
            let cur = ((r.cos * dirs[best].x) + 0) + (r.sin * dirs[best].y)
            let cand = ((r.cos * dirs[k].x) + 0) + (r.sin * dirs[k].y)
            if cur < cand { best = k }
        }
        votes[best] += 1
        unit.append((r.cos, r.sin))
    }
    var dominant = 0
    for k in 1..<4 where votes[dominant] < votes[k] { dominant = k }
    let dx = dirs[dominant].x, dy = dirs[dominant].y
    var keyed = unit.map { u in (c: u.c, s: u.s, key: atan2f((dx * u.s) - (dy * u.c), ((dx * u.c) + 0) + (dy * u.s))) }
    keyed.libcxxSort { $0.key < $1.key }
    let n = keyed.count
    var mc = keyed[n / 2].c, ms = keyed[n / 2].s
    if n % 2 == 0 {
        mc = (mc + keyed[n / 2 - 1].c) * 0.5
        ms = (ms + keyed[n / 2 - 1].s) * 0.5
    }
    if ms == 0 && mc == 0 { return 0 }
    return atan2f(ms, mc) * radToDeg
}

/// CreateCurveRepresentation (use_max_height, a moving-average window of 1) and the mid line RobustBoxEstimation
/// keeps: the midpoints of the parts' left and right edges along the line, thinned to a quarter of the thickness
/// apart, offset to the top and bottom polylines and averaged back. Turned clockwise first for top-to-bottom text.
private func curve(_ boxes: [RotatedBox], _ robust: RotatedBox, topToBottom: Bool) -> Curve {
    var frame = robust
    if topToBottom { layoutTurnClockwise(&frame) }
    var pts: [(x: Float, y: Float)] = []
    var t: Float = 0
    for var b in boxes {
        if topToBottom { layoutTurnClockwise(&b) }
        let x = Float(b.left), y = Float(b.top), w = Float(b.width), h = Float(b.height)
        var p = [x, y, 0, 0, 0, 0, 0, 0]
        if b.angle == 0 {
            (p[2], p[3], p[4], p[5], p[6], p[7]) = (x + w, y, x + w, h + y, x, h + y)
        } else {
            let r = sinCos(b.angle * degToRad)
            p[2] = (r.cos * w) + x
            p[3] = (r.sin * w) + y
            p[4] = p[2] - (r.sin * h)
            p[5] = (r.cos * h) + p[3]
            p[6] = x - (r.sin * h)
            p[7] = (r.cos * h) + y
        }
        pts.append(((p[0] + p[6]) * 0.5, (p[1] + p[7]) * 0.5))
        pts.append(((p[2] + p[4]) * 0.5, (p[3] + p[5]) * 0.5))
        if t < h { t = h }
    }
    let dir = sinCos(frame.angle * degToRad)
    let ox = Float(frame.left), oy = Float(frame.top)
    func key(_ q: (x: Float, y: Float)) -> Float { (dir.cos * (q.x - ox) + 0) + dir.sin * (q.y - oy) }
    pts.libcxxSort { key($0) < key($1) }
    var mid: [(x: Float, y: Float)] = []
    let n = pts.count
    if n > 1 {
        mid.append(pts[0])
        for i in 1..<(n - 1) {
            let dx = pts[i].x - mid[mid.count - 1].x, dy = pts[i].y - mid[mid.count - 1].y
            if dx * dx + dy * dy > t * (t * 0.25) { mid.append(pts[i]) }
        }
    }
    if n > 0 { mid.append(pts[n - 1]) }
    var top: [(x: Float, y: Float)] = [], bottom: [(x: Float, y: Float)] = []
    let half = t * 0.5
    for i in mid.indices.dropFirst() {
        let a = mid[i - 1], b = mid[i]
        let r = sinCos(atan2f(b.x - a.x, a.y - b.y))
        let cx = r.cos * half, cy = r.sin * half
        top.append((a.x - cx, a.y - cy))
        bottom.append((cx + a.x, cy + a.y))
        if i + 1 == mid.count {
            top.append((b.x - cx, b.y - cy))
            bottom.append((cx + b.x, cy + b.y))
        }
    }
    var c = Curve(thickness: Double(t), topToBottom: topToBottom)
    for k in 0..<min(top.count, bottom.count) {
        let x = (top[k].x + bottom[k].x) * 0.5, y = (top[k].y + bottom[k].y) * 0.5
        if k > 0, let last = c.points.last, Float(last.x) == x && Float(last.y) == y { continue }
        c.points.append((Double(x), Double(y)))
    }
    return c
}

extension PageLayout {
    /// google_ocr::box_util::RobustBoxEstimation: the box of the symbols and word breaks below `e`, at their robust
    /// angle; lines and words whose parts' angles spread become curved.
    mutating func robustBoxEstimation(_ e: Int, _ children: [[Int]]) {
        var boxes: [RotatedBox] = []
        for d in descendants(of: e, children) {
            let ent = entities[d]
            if ent.type == .symbol { boxes.append(ent.box ?? RotatedBox()) }
            if ent.type == .word, let b = ent.wordBreak?.box { boxes.append(b) }
        }
        if boxes.isEmpty { return }
        let angles = boxes.map(\.angle)
        let angle = robustAngle(angles)
        var out = RotatedBox()
        out.angle = angle
        for b in boxes {
            if out.width < 1 || out.height <= 0 {
                out.left = b.left
                out.top = b.top
                out.width = 1
                out.height = 1
            }
            layoutExpandBox(b, &out)
        }
        if entities[e].type == .word || entities[e].type == .line {
            let r = sinCos(angle * degToRad)
            var minCos: Float = 1
            for a in angles {
                let ra = sinCos(a * degToRad)
                let d = (r.sin * ra.sin) + ((r.cos * ra.cos) + 0)
                if d < minCos { minCos = d }
            }
            if Double(minCos) < 0.99 { out.curve = curve(boxes, out, topToBottom: entities[e].writingDirection == 2) }
        }
        entities[e].box = out
    }

    // MARK: SortChildrenOfEntity

    /// SortChildrenOfEntity with CompareByBox: in the parent's frame, each child is ranked by how many siblings come
    /// before it, and the children take their slots in that (stable) order, so `children` stays valid. `track`
    /// follows the reorder.
    mutating func sortChildren(of e: Int, _ children: [[Int]], track: inout [Int]) {
        let ch = children[e]
        guard let pbox = entities[e].box else { return }
        let negAngle = -floatBox(pbox).angle
        let order = entities[e].textlineOrder ?? 0, direction = entities[e].writingDirection ?? 0
        let keys: [RotatedBox?] = ch.map { c in
            guard var b = entities[c].box else { return nil }
            let r = sinCos(negAngle * degToRad)
            let x = Float(b.left), y = Float(b.top)
            let ny = ((r.sin * x) + 0) + (r.cos * y)
            b.left = layoutRoundToInt(((r.cos * x) + 0) - (r.sin * y))
            b.top = layoutRoundToInt(ny)
            b.angle = normalizeAngle(negAngle + b.angle)
            Self.canonicalizeMinAbsAngle(&b)
            return b
        }
        func less(_ ia: Int, _ ib: Int) -> Bool {
            guard let a = keys[ia] else { return false }
            guard let b = keys[ib] else { return true }
            if order & ~1 == 2 {
                let cb = Int(Double(b.height) * 0.5 + Double(b.top)), ca = Int(Double(a.height) * 0.5 + Double(a.top))
                if a.top + a.height <= cb || a.top > cb || b.top + b.height <= ca || b.top > ca {
                    return order == 2 ? ca < cb : ca > cb
                }
                return direction != 0 ? a.left + a.width > b.left + b.width : a.left < b.left
            }
            let ca = Int(Double(a.width) * 0.5 + Double(a.left)), cb = Int(Double(b.width) * 0.5 + Double(b.left))
            if a.left + a.width < cb || a.left > cb || b.left + b.width < ca || b.left > ca {
                return order != 0 ? ca > cb : ca < cb
            }
            return direction == 2 ? a.top < b.top : a.top > b.top
        }
        let n = ch.count
        var priority = [Int](repeating: 0, count: n)
        for i in 0..<n {
            for j in 0..<n where i != j && less(i, j) { priority[j] += 1 }
        }
        var idx = Array(0..<n)
        idx.stableSort { priority[$0] < priority[$1] }
        var newOrder = Array(entities.indices)
        for k in 0..<n { newOrder[ch[k]] = ch[idx[k]] }
        let remap = reorder(newOrder)
        track = track.map { $0 >= 0 ? remap[$0] : $0 }
    }

    /// CanonicalizeWithMinimumAbsoluteAngle: turns the box by quarter turns until its angle is in [-45, 45].
    private static func canonicalizeMinAbsAngle(_ b: inout RotatedBox) {
        var i = b.angle
        let a = normalizeAngle(i)
        var v = a <= 45 ? a : a + -360
        while v < -45 {
            let r = sinCos(i * degToRad)
            let w = Float(b.width)
            let l = layoutRoundToInt((r.cos * w) + Float(b.left))
            let t = layoutRoundToInt((r.sin * w) + Float(b.top))
            b.left = l
            b.top = t
            swap(&b.width, &b.height)
            i = normalizeAngle(i + 90)
            v = v + 90
        }
        b.angle = v
    }
}

extension PageLayout {
    /// ClusterSortGcnStep's part OCR mode uses: each entity's box and confidence estimated again from its symbols (the
    /// detector's box for a line can reach well past its text, which changes how OCR mode joins lines into
    /// paragraphs), empty paragraphs deleted, and each paragraph's lines sorted. `lines` (entity indices) follow the
    /// entities as they move.
    mutating func fitBoxes(tracking lines: inout [Int]) {
        func track(_ remap: [Int]) { lines = lines.map { $0 >= 0 ? remap[$0] : -1 } }

        track(reorderUsingDfs())
        var children = childLists()
        for e in descendants(children).reversed() { robustBoxEstimation(e, children) }
        recomputeConfidencesFromSymbols()
        children = childLists()
        var delete = [Bool](repeating: false, count: entities.count)
        for i in entities.indices where entities[i].type == .paragraph {
            if children[i].isEmpty {
                delete[i] = true
                continue
            }
            let p = entities[i]
            if p.orientation == nil && p.writingDirection == nil && p.textlineOrder == nil {
                let c = entities[children[i][0]]
                entities[i].orientation = c.orientation
                entities[i].writingDirection = c.writingDirection
                entities[i].textlineOrder = c.textlineOrder
            }
        }
        track(deleteWithDescendants(delete))
        children = childLists()
        for i in entities.indices where entities[i].type == .paragraph { sortChildren(of: i, children, track: &lines) }
    }
}
