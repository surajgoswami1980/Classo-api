import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ClassEntity } from '../../entities/class.entity';
import { SectionEntity } from '../../entities/section.entity';
import { SubjectEntity } from '../../entities/subject.entity';

@Injectable()
export class SchoolService {
  constructor(
    @InjectRepository(ClassEntity)
    private classRepo: Repository<ClassEntity>,
    @InjectRepository(SectionEntity)
    private sectionRepo: Repository<SectionEntity>,
    @InjectRepository(SubjectEntity)
    private subjectRepo: Repository<SubjectEntity>,
  ) {}

  async getClasses(schoolId: number) {
    return this.classRepo.find({
      where: { school_id: schoolId },
      order: { numeric_order: 'ASC', name: 'ASC' },
    });
  }

  async getSections(schoolId: number, classId: number) {
    return this.sectionRepo.find({
      where: { school_id: schoolId, class_id: classId },
      order: { name: 'ASC' },
    });
  }

  /**
   * Subjects of the school, optionally for one class. Each row also carries the
   * teachers assigned in the admin panel (subject_teachers) so apps can show
   * "who teaches what" and pre-select the teacher.
   */
  async getSubjects(schoolId: number, classId?: number, studentId?: number) {
    const params: any[] = [schoolId];
    let where = 's.school_id = ?';
    if (classId) {
      where += ' AND s.class_id = ?';
      params.push(classId);
    }
    if (studentId) {
      // Only the subjects this student is enrolled in.
      where += ' AND s.id IN (SELECT subject_id FROM student_subjects WHERE student_id = ?)';
      params.push(studentId);
    }

    const subjects = await this.subjectRepo.query(
      `SELECT s.id, s.name, s.code, s.class_id, s.type
       FROM subjects s
       WHERE ${where}
       ORDER BY s.name`,
      params,
    );
    if (subjects.length === 0) return [];

    // Table may not exist on a server that has not run the latest admin migration yet.
    let links: any[] = [];
    try {
      links = await this.subjectRepo.query(
        `SELECT st.subject_id, st.section_id, st.teacher_id, u.name AS teacher_name
         FROM subject_teachers st
         JOIN users u ON u.id = st.teacher_id
         WHERE st.school_id = ?`,
        [schoolId],
      );
    } catch {
      links = [];
    }

    const bySubject = new Map<number, any[]>();
    for (const l of links) {
      const k = Number(l.subject_id);
      if (!bySubject.has(k)) bySubject.set(k, []);
      bySubject.get(k)!.push({
        teacher_id: l.teacher_id,
        teacher_name: l.teacher_name,
        section_id: l.section_id,
      });
    }

    return subjects.map((s: any) => ({ ...s, teachers: bySubject.get(Number(s.id)) || [] }));
  }
}
