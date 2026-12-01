import { Injectable, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { ExamEntity } from '../../entities/exam.entity';
import { StudentMarksEntity } from '../../entities/student-marks.entity';
import { StudentEntity } from '../../entities/student.entity';
import { SubjectEntity } from '../../entities/subject.entity';
import { SchoolEntity } from '../../entities/school.entity';
import { RedisService } from '../../common/providers/redis.service';

@Injectable()
export class ExamService {
  constructor(
    @InjectRepository(ExamEntity) private examRepo: Repository<ExamEntity>,
    @InjectRepository(StudentMarksEntity) private marksRepo: Repository<StudentMarksEntity>,
    @InjectRepository(StudentEntity) private studentRepo: Repository<StudentEntity>,
    @InjectRepository(SubjectEntity) private subjectRepo: Repository<SubjectEntity>,
    @InjectRepository(SchoolEntity) private schoolRepo: Repository<SchoolEntity>,
    private redis: RedisService,
  ) {}

  /**
   * Resolve school branding (name/logo/address/colors) for report-card PDFs.
   * Falls back to sensible defaults if a field is not configured.
   */
  async getSchoolBranding(schoolId: number) {
    const school = await this.schoolRepo.findOne({ where: { id: schoolId } });
    const settings = (school?.settings as Record<string, any>) || {};
    const addressParts = [school?.address, school?.city, school?.state, school?.pincode]
      .filter((p) => p && String(p).trim().length > 0);

    return {
      name: school?.name || 'School',
      logo_url: school?.logo || '',
      address: addressParts.join(', '),
      primary_color: settings.primary_color || '#2563eb',
      board_affiliation: school?.board_affiliation || '',
    };
  }

  /**
   * Create a new exam
   */
  async createExam(schoolId: number, dto: CreateExamDto) {
    const exam = this.examRepo.create({
      school_id: schoolId,
      academic_session_id: dto.academic_session_id,
      name: dto.name,
      exam_type: dto.exam_type,
      start_date: dto.start_date,
      end_date: dto.end_date,
    });
    return this.examRepo.save(exam);
  }

  /**
   * List the subjects configured for an exam+class — drives the subject
   * dropdown on the marks-entry page, which needs an exam_subject_id
   * before it can call marks/entry-data or marks/enter.
   */
  async getExamSubjects(schoolId: number, examId: number, classId: number) {
    return this.subjectRepo.query(
      `SELECT es.id as id, es.subject_id, sub.name as subject_name,
              es.max_marks, es.passing_marks
       FROM exam_subjects es
       JOIN subjects sub ON sub.id = es.subject_id
       WHERE es.school_id = ? AND es.exam_id = ? AND es.class_id = ?
       ORDER BY sub.name`,
      [schoolId, examId, classId],
    );
  }

  /**
   * List exams for a school
   */
  async listExams(schoolId: number, sessionId?: number, publishedOnly = false) {
    const query = this.examRepo.createQueryBuilder('e')
      .where('e.school_id = :schoolId', { schoolId })
      .orderBy('e.created_at', 'DESC');

    if (publishedOnly) {
      query.andWhere('e.is_published = 1');
    }

    if (sessionId) {
      query.andWhere('e.academic_session_id = :sessionId', { sessionId });
    }

    return query.getMany();
  }

  /**
   * Get marks entry page data — students + existing marks for a subject in an exam
   */
  async getMarksEntryData(schoolId: number, examId: number, examSubjectId: number, classId: number, sectionId: number) {
    // Only students who actually study this subject (student_subjects) are listed.
    const [subj] = await this.marksRepo.query(`SELECT subject_id FROM exam_subjects WHERE id = ? AND exam_id = ? AND school_id = ? LIMIT 1`, [examSubjectId, examId, schoolId]);
    if (!subj) throw new NotFoundException('This subject is not part of the exam');
    const enrolledRows = await this.marksRepo.query(`SELECT student_id FROM student_subjects WHERE school_id = ? AND subject_id = ?`, [schoolId, subj.subject_id]);
    const enrolledIds = new Set<number>(enrolledRows.map((r: any) => Number(r.student_id)));

    const classStudents = await this.studentRepo.find({
      where: { school_id: schoolId, class_id: classId, section_id: sectionId, status: 'active' },
      relations: ['user'],
      order: { roll_number: 'ASC' },
    });
    const students = classStudents.filter((s) => enrolledIds.has(Number(s.id)));

    // Get existing marks
    const existingMarks = await this.marksRepo.find({
      where: { school_id: schoolId, exam_id: examId, exam_subject_id: examSubjectId },
    });

    const marksMap = new Map(existingMarks.map(m => [m.student_id, m]));

    return {
      students: students.map(s => ({
        student_id: s.id,
        roll_number: s.roll_number,
        name: s.user?.name || '',
        marks_obtained: marksMap.get(s.id)?.marks_obtained ?? null,
        is_absent: Number(marksMap.get(s.id)?.is_absent ?? 0) === 1,
        grade: marksMap.get(s.id)?.grade ?? null,
        remarks: marksMap.get(s.id)?.remarks ?? null,
      })),
      total_students: students.length,
      marks_entered: existingMarks.length,
    };
  }

  /**
   * Enter/Update marks (bulk) — used by teacher or admin
   */
  async enterMarks(schoolId: number, dto: EnterMarksDto, enteredBy: number) {
    const { exam_id, exam_subject_id, marks } = dto;

    // Trust the saved exam schedule for the maximum, not the client. The subject must
    // belong to this school and this exam.
    const [es] = await this.marksRepo.query(
      `SELECT max_marks FROM exam_subjects WHERE id = ? AND exam_id = ? AND school_id = ? LIMIT 1`,
      [exam_subject_id, exam_id, schoolId],
    );
    if (!es) throw new NotFoundException('This subject is not part of the exam');
    const max_marks = Number(es.max_marks);

    // Validate marks don't exceed max (absent students carry no marks)
    const invalidMarks = marks.filter(m => !m.is_absent && Number(m.marks_obtained) > max_marks);
    if (invalidMarks.length > 0) {
      throw new BadRequestException(
        `Marks cannot exceed ${max_marks}. Invalid entries for students: ${invalidMarks.map(m => m.student_id).join(', ')}`,
      );
    }

    // Marks can only be recorded for students who study this subject.
    const enrolled = await this.marksRepo.query(`SELECT student_id FROM student_subjects WHERE school_id = ? AND subject_id = (SELECT subject_id FROM exam_subjects WHERE id = ?)`, [schoolId, exam_subject_id]);
    const enrolledSet = new Set<number>(enrolled.map((r: any) => Number(r.student_id)));
    const notEnrolled = marks.filter((m) => !enrolledSet.has(Number(m.student_id)));
    if (notEnrolled.length > 0) {
      throw new BadRequestException(`These students do not take this subject: ${notEnrolled.map((m) => m.student_id).join(', ')}`);
    }

    const results: StudentMarksEntity[] = [];
    for (const item of marks) {
      const absent = !!item.is_absent;
      // Calculate grade automatically; absentees are shown as AB
      const grade = absent ? 'AB' : this.calculateGrade((Number(item.marks_obtained) / max_marks) * 100);
      const obtained = absent ? null : Number(item.marks_obtained);

      const existing = await this.marksRepo.findOne({
        where: { school_id: schoolId, student_id: item.student_id, exam_subject_id },
      });

      if (existing) {
        existing.marks_obtained = obtained;
        existing.is_absent = absent ? 1 : 0;
        existing.grade = grade;
        existing.remarks = item.remarks || existing.remarks;
        existing.entered_by = enteredBy;
        results.push(await this.marksRepo.save(existing));
      } else {
        const record = this.marksRepo.create({
          school_id: schoolId,
          exam_id,
          exam_subject_id,
          student_id: item.student_id,
          marks_obtained: obtained,
          is_absent: absent ? 1 : 0,
          grade,
          remarks: item.remarks,
          entered_by: enteredBy,
        });
        results.push(await this.marksRepo.save(record));
      }
    }

    // Invalidate cached report cards
    await this.redis.delPattern(`report_card:${schoolId}:${exam_id}:*`);

    return {
      message: `Marks entered for ${results.length} students`,
      exam_id,
      exam_subject_id,
    };
  }

  /**
   * Get full report card for a student — all subjects in an exam
   */
  async getReportCard(
    schoolId: number,
    studentId: number,
    examId: number,
    viewer?: { user_id: number; role: string },
  ) {
    // Get student info
    const student = await this.studentRepo.findOne({
      where: { id: studentId, school_id: schoolId },
      relations: ['user'],
    });
    if (!student) throw new NotFoundException('Student not found');

    // Get exam info
    const exam = await this.examRepo.findOne({ where: { id: examId, school_id: schoolId } });
    if (!exam) throw new NotFoundException('Exam not found');

    // Students and parents only ever see their own card, and only once results are published.
    if (viewer && (viewer.role === 'student' || viewer.role === 'parent')) {
      if (Number(student.user_id) !== Number(viewer.user_id)) {
        throw new ForbiddenException('You can only view your own report card');
      }
      if (!exam.is_published) {
        throw new ForbiddenException('Results for this exam have not been published yet');
      }
    }

    const cacheKey = `report_card:${schoolId}:${examId}:${studentId}`;
    const cached = await this.redis.getJson(cacheKey);
    if (cached) return cached;

    // Get all marks for this student in this exam
    const marks = await this.marksRepo
      .createQueryBuilder('m')
      .where('m.school_id = :schoolId', { schoolId })
      .andWhere('m.exam_id = :examId', { examId })
      .andWhere('m.student_id = :studentId', { studentId })
      .getMany();

    // Subjects this student studies (a student is only marked on, and ranked over, those).
    const enrolledRows = await this.marksRepo.query(`SELECT subject_id FROM student_subjects WHERE student_id = ?`, [studentId]);
    const enrolledSubjects = new Set<number>(enrolledRows.map((r: any) => Number(r.subject_id)));

    // Get exam subjects with subject details
    const examSubjects = await this.marksRepo.query(`
      SELECT es.id as exam_subject_id, es.class_id, es.subject_id, es.max_marks, es.passing_marks, es.exam_date,
             s.name as subject_name, s.code as subject_code
      FROM exam_subjects es
      JOIN subjects s ON s.id = es.subject_id
      WHERE es.school_id = ? AND es.exam_id = ?
      ORDER BY s.name
    `, [schoolId, examId]);

    // Build subject-wise marks. Both sides are coerced to Number: MySQL
    // DECIMAL columns come back as strings from both raw queries (mysql2)
    // and TypeORM's own repo (no transformer on these entities), which
    // previously broke the Map lookup (string vs number keys — marks
    // never matched) and turned the running totals into string
    // concatenation instead of arithmetic.
    const marksMap = new Map(marks.map(m => [Number(m.exam_subject_id), m]));
    let totalObtained = 0;
    let totalMax = 0;
    let totalPassed = true;
    let missing = 0;

    // Only the subjects configured for THIS student's class count.
    const subjectResults = examSubjects
      .filter((es: any) => Number(es.class_id) === Number(student.class_id) && enrolledSubjects.has(Number(es.subject_id)))
      .map((es: any) => {
        const mark = marksMap.get(Number(es.exam_subject_id));
        const maxMarks = Number(es.max_marks);
        const passingMarks = Number(es.passing_marks);
        const absent = !!mark && Number(mark.is_absent) === 1;
        const obtained = mark && !absent ? Number(mark.marks_obtained) : 0;
        const passed = !!mark && !absent && obtained >= passingMarks;
        totalObtained += obtained;
        totalMax += maxMarks;
        if (!mark) missing++;
        else if (!passed) totalPassed = false;

        return {
          subject_name: es.subject_name,
          subject_code: es.subject_code,
          max_marks: maxMarks,
          passing_marks: passingMarks,
          marks_obtained: mark && !absent ? obtained : null,
          is_absent: absent,
          grade: mark?.grade ?? '-',
          passed,
          exam_date: es.exam_date,
        };
      });

    const totalPercentage = totalMax > 0 ? Math.round((totalObtained / totalMax) * 100 * 100) / 100 : 0;

    // Calculate rank among classmates
    const classRank = await this.calculateRank(schoolId, examId, student.class_id, student.section_id, studentId);

    // Get class average
    const classAvg = await this.getClassAverage(schoolId, examId, student.class_id, student.section_id);

    const reportCard = {
      student: {
        id: student.id,
        name: student.user?.name || '',
        roll_number: student.roll_number,
        admission_number: student.admission_number,
        class_id: student.class_id,
        section_id: student.section_id,
      },
      exam: {
        id: exam.id,
        name: exam.name,
        exam_type: exam.exam_type,
      },
      subjects: subjectResults,
      summary: {
        total_marks_obtained: totalObtained,
        total_max_marks: totalMax,
        percentage: totalPercentage,
        overall_grade: this.calculateGrade(totalPercentage),
        result: missing > 0 || subjectResults.length === 0 ? 'PENDING' : totalPassed ? 'PASS' : 'FAIL',
        rank: classRank,
        class_average: classAvg,
      },
    };

    // Cache for 15 minutes
    await this.redis.setJson(cacheKey, reportCard, 900);

    return reportCard;
  }

  /**
   * Percentage per student in a class/section for one exam. Each student is measured only
   * over the subjects they study AND have a mark entry for, so students with different
   * subject sets are ranked fairly. Absent counts as 0 marks (max still counts).
   */
  private async sectionPercentages(schoolId: number, examId: number, classId: number, sectionId: number) {
    const rows = await this.marksRepo.query(`
      SELECT m.student_id,
             COALESCE(SUM(CASE WHEN m.is_absent = 1 THEN 0 ELSE m.marks_obtained END), 0) AS got,
             SUM(es.max_marks) AS max_total
      FROM student_marks m
      JOIN exam_subjects es ON es.id = m.exam_subject_id
      JOIN students s ON s.id = m.student_id
      JOIN student_subjects ss ON ss.student_id = m.student_id AND ss.subject_id = es.subject_id
      WHERE m.school_id = ? AND m.exam_id = ? AND s.class_id = ? AND s.section_id = ?
      GROUP BY m.student_id
    `, [schoolId, examId, classId, sectionId]);

    return rows
      .map((r: any) => ({
        student_id: Number(r.student_id),
        pct: Number(r.max_total) > 0 ? (Number(r.got) / Number(r.max_total)) * 100 : 0,
      }))
      .sort((a: any, b: any) => b.pct - a.pct);
  }

  /**
   * Rank within class/section (ties share a rank: 1,2,2,4).
   */
  private async calculateRank(schoolId: number, examId: number, classId: number, sectionId: number, studentId: number): Promise<number> {
    const list = await this.sectionPercentages(schoolId, examId, classId, sectionId);
    const mine = list.find((r: any) => r.student_id === Number(studentId));
    if (!mine) return 0;
    return list.filter((r: any) => r.pct > mine.pct + 1e-9).length + 1;
  }

  /**
   * Get class average percentage
   */
  private async getClassAverage(schoolId: number, examId: number, classId: number, sectionId: number): Promise<number> {
    const list = await this.sectionPercentages(schoolId, examId, classId, sectionId);
    if (list.length === 0) return 0;
    const avg = list.reduce((a: number, r: any) => a + r.pct, 0) / list.length;
    return Math.round(avg * 100) / 100;
  }
  /**
   * Grade calculation (configurable per school later)
   */
  private calculateGrade(percentage: number): string {
    if (percentage >= 91) return 'A+';
    if (percentage >= 81) return 'A';
    if (percentage >= 71) return 'B+';
    if (percentage >= 61) return 'B';
    if (percentage >= 51) return 'C+';
    if (percentage >= 41) return 'C';
    if (percentage >= 33) return 'D';
    return 'F';
  }

  /**
   * Publish exam — makes results visible to students/parents
   */
  async publishExam(schoolId: number, examId: number) {
    const exam = await this.examRepo.findOne({ where: { id: examId, school_id: schoolId } });
    if (!exam) throw new NotFoundException('Exam not found');

    exam.is_published = 1;
    await this.examRepo.save(exam);

    return { message: 'Exam results published successfully', exam_id: examId };
  }

  /**
   * Class-wise result analysis
   */
  async getResultAnalysis(schoolId: number, examId: number, classId: number) {
    const results = await this.marksRepo.query(`
      SELECT 
        s.name as subject_name,
        COUNT(DISTINCT m.student_id) as total_students,
        AVG(m.marks_obtained) as avg_marks,
        MAX(m.marks_obtained) as highest,
        MIN(m.marks_obtained) as lowest,
        es.max_marks,
        es.passing_marks,
        SUM(CASE WHEN m.marks_obtained >= es.passing_marks THEN 1 ELSE 0 END) as passed_count
      FROM student_marks m
      JOIN exam_subjects es ON es.id = m.exam_subject_id
      JOIN subjects s ON s.id = es.subject_id
      WHERE m.school_id = ? AND m.exam_id = ? AND es.class_id = ?
      GROUP BY es.id, s.name, es.max_marks, es.passing_marks
      ORDER BY s.name
    `, [schoolId, examId, classId]);

    return results.map((r: any) => ({
      ...r,
      pass_percentage: r.total_students > 0 ? Math.round((r.passed_count / r.total_students) * 100) : 0,
      avg_percentage: r.max_marks > 0 ? Math.round((r.avg_marks / r.max_marks) * 100) : 0,
    }));
  }
}

// ─── DTOs ──────────────────────────────────────────────────────

export class CreateExamDto {
  academic_session_id: number;
  name: string;
  exam_type: string;
  start_date?: string;
  end_date?: string;
}

export class EnterMarksDto {
  exam_id: number;
  exam_subject_id: number;
  /** Ignored by the server (the saved exam schedule decides); kept so older clients still work. */
  max_marks?: number;
  marks: { student_id: number; marks_obtained?: number; is_absent?: boolean; remarks?: string }[];
}
